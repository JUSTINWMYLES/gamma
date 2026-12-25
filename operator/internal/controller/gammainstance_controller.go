package controller

import (
	"context"
	"fmt"
	"net/url"
	"strings"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	"k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/util/retry"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/controller-runtime/pkg/log"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// gammaInstanceFinalizer ensures resources that are not garbage-collected via
// owner references (the Redis StatefulSet's VolumeClaimTemplate PVCs) are
// cleaned up when a GammaInstance is deleted (D13).
const gammaInstanceFinalizer = "gamma.io/gammainstance-finalizer"

// GammaInstanceReconciler reconciles a GammaInstance object.
type GammaInstanceReconciler struct {
	client.Client
	Scheme *runtime.Scheme
	// APIReader is an uncached reader (mgr.GetAPIReader()) used for the
	// credential checksums (INF-13), so a Secret created earlier in the same
	// reconcile is always visible. Optional — falls back to Client in tests.
	APIReader client.Reader
}

// RBAC markers. These document the UNION of permissions the operator uses;
// helm/gamma-operator/templates/clusterrole.yaml splits them (M10) into a
// cluster-wide read role (+ rolebindings, bind, leases, events) and the
// per-namespace `-resources` write role. TestRBACMarkersCoverHelmChart keeps
// the two in sync — update both together.
// +kubebuilder:rbac:groups=gamma.io,resources=gammainstances,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=gamma.io,resources=gammainstances/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=gamma.io,resources=gammainstances/finalizers,verbs=update
// +kubebuilder:rbac:groups=apps,resources=deployments;statefulsets,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=services;configmaps;persistentvolumeclaims,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=secrets,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=policy,resources=poddisruptionbudgets,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=autoscaling,resources=horizontalpodautoscalers,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=networking.k8s.io,resources=ingresses;networkpolicies,verbs=get;list;watch;create;update;patch;delete
// Gateway API mode: HTTPRoutes attached to the user's Gateway.
// +kubebuilder:rbac:groups=gateway.networking.k8s.io,resources=httproutes,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=rbac.authorization.k8s.io,resources=rolebindings,verbs=get;list;watch;create;update;patch;delete
// INF-01: `bind` on exactly the per-namespace write role (default release name).
// +kubebuilder:rbac:groups=rbac.authorization.k8s.io,resources=clusterroles,verbs=bind,resourceNames=gamma-operator-resources
// +kubebuilder:rbac:groups="",resources=namespaces,verbs=get;list;watch
// +kubebuilder:rbac:groups=coordination.k8s.io,resources=leases,verbs=get;create;update
// INF-16: leader election + controller Events.
// +kubebuilder:rbac:groups="",resources=events,verbs=create;patch
// +kubebuilder:rbac:groups=events.k8s.io,resources=events,verbs=create;patch

// Reconcile performs a single reconciliation loop for a GammaInstance CR.
func (r *GammaInstanceReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	logger := log.FromContext(ctx)

	instance := &gammav1alpha1.GammaInstance{}
	if err := r.Get(ctx, req.NamespacedName, instance); err != nil {
		if errors.IsNotFound(err) {
			logger.Info("GammaInstance resource not found, likely deleted")
			return ctrl.Result{}, nil
		}
		return ctrl.Result{}, err
	}

	// D13: manage the cleanup finalizer before anything else. While the
	// instance is live, ensure the finalizer is present; once it is being
	// deleted, run finalization and remove the finalizer so the object can go.
	if instance.DeletionTimestamp.IsZero() {
		if !controllerutil.ContainsFinalizer(instance, gammaInstanceFinalizer) {
			controllerutil.AddFinalizer(instance, gammaInstanceFinalizer)
			if err := r.Update(ctx, instance); err != nil {
				return ctrl.Result{}, fmt.Errorf("adding finalizer: %w", err)
			}
		}
	} else {
		if controllerutil.ContainsFinalizer(instance, gammaInstanceFinalizer) {
			if err := r.finalizeInstance(ctx, instance); err != nil {
				return ctrl.Result{}, err
			}
			controllerutil.RemoveFinalizer(instance, gammaInstanceFinalizer)
			if err := r.Update(ctx, instance); err != nil {
				return ctrl.Result{}, fmt.Errorf("removing finalizer: %w", err)
			}
		}
		return ctrl.Result{}, nil
	}

	// D11/D15: an over-replica server spec is a permanent configuration
	// error — mark Failed and stop (no requeue will ever fix the spec).
	if requested := instance.Spec.Server.ServerReplicas(); capServerReplicas(instance, requested) != requested {
		return r.setFailedStatus(ctx, instance, "ServerReplicas", fmt.Errorf(
			"spec.server.replicas > 1 (got %d) needs per-pod routing — Redis enabled and a public "+
				"server URL (networking.host, networking.ingress.host in ingress mode, or client.serverUrl) so each pod gets its own "+
				"path — or a @colyseus/proxy layer (the gamma.io/colyseus-proxy annotation). "+
				"Colyseus rooms live in local memory, so a client must reach the pod that hosts its room",
			requested))
	}

	// D11: so is a networking mode without its settings.
	if err := networkingSpecError(instance); err != nil {
		return r.setFailedStatus(ctx, instance, "Networking", err)
	}

	// D12: write the initial phase via a fresh fetch under RetryOnConflict so
	// the later status aggregation never operates on a stale copy.
	if instance.Status.Phase == "" || instance.Status.Phase == "Pending" {
		if err := r.updateStatusWithRetry(ctx, req.NamespacedName, func(fresh *gammav1alpha1.GammaInstance) error {
			if fresh.Status.Phase == "" || fresh.Status.Phase == "Pending" {
				fresh.Status.Phase = "Deploying"
			}
			return nil
		}); err != nil {
			logger.Error(err, "failed to update status to Deploying")
			return ctrl.Result{}, err
		}
	}

	// Step 0 (M10): grant the operator namespaced access to THIS instance's
	// namespace (RoleBinding → resources ClusterRole) BEFORE managing any
	// resource in it. The RoleBinding is owner-ref'd to the instance, so it is
	// cleaned up automatically when the instance is deleted.
	if err := r.reconcileOperatorRoleBinding(ctx, instance); err != nil {
		return r.transientError(ctx, instance, "OperatorRoleBinding", err)
	}

	// Step 1: Reconcile Redis (if enabled).
	if instance.Spec.Redis.IsRedisEnabled() {
		// D2: provision an auth password before anything references it so the
		// StatefulSet and the server env can embed it in the same pass.
		if err := r.reconcileRedisAuthSecret(ctx, instance); err != nil {
			return r.transientError(ctx, instance, "RedisAuthSecret", err)
		}
		if err := r.reconcileRedisConfigMap(ctx, instance); err != nil {
			return r.transientError(ctx, instance, "RedisConfigMap", err)
		}
		if err := r.reconcileRedisStatefulSet(ctx, instance); err != nil {
			return r.transientError(ctx, instance, "RedisStatefulSet", err)
		}
		if err := r.reconcileRedisService(ctx, instance); err != nil {
			return r.transientError(ctx, instance, "RedisService", err)
		}
		// D18: single-replica Redis with persistent data — block voluntary
		// disruption of the only replica.
		if err := r.reconcilePodDisruptionBudget(ctx, instance, redisName(instance), "redis", 0); err != nil {
			return r.transientError(ctx, instance, "RedisPodDisruptionBudget", err)
		}
	} else {
		// M7/D41: flipping spec.redis.enabled=false must tear down the Redis
		// resources instead of leaking them forever. getAndDelete tolerates
		// NotFound, so this is idempotent on the disable path, and (INF-15)
		// only deletes objects this instance actually controls.
		redisResources := []clientObjectKey{
			{name: redisName(instance), object: &appsv1.StatefulSet{}},
			{name: redisName(instance), object: &corev1.Service{}},
			{name: fmt.Sprintf("%s-redis-config", instance.Name), object: &corev1.ConfigMap{}},
			{name: redisName(instance), object: &policyv1.PodDisruptionBudget{}},
			{name: redisAuthSecretName(instance), object: &corev1.Secret{}},
		}
		for _, item := range redisResources {
			if err := r.getAndDelete(ctx, instance, item); err != nil {
				return r.transientError(ctx, instance, "RedisCleanup", err)
			}
		}
	}

	// Step 2: Reconcile the in-cluster object store (SeaweedFS), deployed only
	// when Audio Overlay or News Broadcast clip storage uses the object store
	// and no external bucket service is configured. (News Broadcast speech
	// itself needs nothing in the cluster: the server calls the cloud speech
	// API and only gets env, see buildTTSEnv.)
	if deploysObjectStore(instance) {
		// D1: generate random object-store credentials (when no user SecretRef)
		// before the SeaweedFS deployment and its clients reference them.
		if err := r.reconcileObjectStoreAuthSecret(ctx, instance); err != nil {
			return r.transientError(ctx, instance, "ObjectStoreAuthSecret", err)
		}
		if err := r.reconcileObjectStorePVC(ctx, instance); err != nil {
			return r.transientError(ctx, instance, "ObjectStorePVC", err)
		}
		if err := r.reconcileObjectStoreService(ctx, instance); err != nil {
			return r.transientError(ctx, instance, "ObjectStoreService", err)
		}
		if err := r.reconcileObjectStoreDeployment(ctx, instance); err != nil {
			return r.transientError(ctx, instance, "ObjectStoreDeployment", err)
		}
		// INF-05: only this instance's pods may reach the S3 API.
		if err := r.reconcileObjectStoreNetworkPolicy(ctx, instance); err != nil {
			return r.transientError(ctx, instance, "ObjectStoreNetworkPolicy", err)
		}
		// D18: single-replica SeaweedFS with persistent data — block voluntary
		// disruption of the only replica.
		if err := r.reconcilePodDisruptionBudget(ctx, instance, objectStoreName(instance), objectStoreComponent, 0); err != nil {
			return r.transientError(ctx, instance, "ObjectStorePodDisruptionBudget", err)
		}
	} else {
		if err := r.cleanupObjectStore(ctx, instance); err != nil {
			logger.Error(err, "failed to cleanup object store resources")
		}
	}

	// Step 3: Reconcile Server.
	if err := r.reconcileServerWorkload(ctx, instance); err != nil {
		return r.transientError(ctx, instance, "ServerDeployment", err)
	}
	if err := r.reconcileServerService(ctx, instance); err != nil {
		return r.transientError(ctx, instance, "ServerService", err)
	}
	serverRoutes, err := r.serverPodRouteCount(ctx, instance)
	if err != nil {
		return r.transientError(ctx, instance, "ServerPodServices", err)
	}
	if err := r.reconcileServerPodServices(ctx, instance, serverRoutes); err != nil {
		return r.transientError(ctx, instance, "ServerPodServices", err)
	}
	// Per-pod routing: evictions (node drains) take one server pod at a time,
	// so the other can take over its rooms.
	if usesPerPodRouting(instance) {
		if err := r.reconcilePodDisruptionBudget(ctx, instance, serverName(instance), "server", 1); err != nil {
			return r.transientError(ctx, instance, "ServerPodDisruptionBudget", err)
		}
	} else if err := r.getAndDelete(ctx, instance, clientObjectKey{name: serverName(instance), object: &policyv1.PodDisruptionBudget{}}); err != nil {
		logger.Error(err, "failed to cleanup server PodDisruptionBudget")
	}

	// Step 4: Reconcile Client.
	if err := r.reconcileClientDeployment(ctx, instance); err != nil {
		return r.transientError(ctx, instance, "ClientDeployment", err)
	}
	if err := r.reconcileClientService(ctx, instance); err != nil {
		return r.transientError(ctx, instance, "ClientService", err)
	}

	// Step 5: Reconcile networking: a Cloudflare Tunnel (cloudflared), Gateway
	// API HTTPRoutes or the deprecated Ingress, and remove the other modes'
	// objects.
	networking, err := r.reconcileNetworking(ctx, instance, serverRoutes)
	if err != nil {
		return r.transientError(ctx, instance, "Networking", err)
	}

	// Step 6: Reconcile HPA.
	if instance.Spec.Autoscaling != nil && instance.Spec.Autoscaling.Enabled {
		if err := r.reconcileHPA(ctx, instance); err != nil {
			return r.transientError(ctx, instance, "HPA", err)
		}
	} else {
		if err := r.cleanupHPA(ctx, instance); err != nil {
			logger.Error(err, "failed to cleanup HPA")
		}
	}

	// Step 7: Update status.
	if err := r.updateStatus(ctx, instance, networking); err != nil {
		logger.Error(err, "failed to update status")
		return ctrl.Result{}, err
	}

	return ctrl.Result{RequeueAfter: 30 * time.Second}, nil
}

// updateStatusWithRetry re-fetches the instance and applies mutate inside a
// RetryOnConflict loop, so status writes never operate on a stale copy of the
// object (D12). Non-conflict errors from mutate or the update are returned
// immediately; conflicts re-run the whole closure against a fresh fetch.
func (r *GammaInstanceReconciler) updateStatusWithRetry(ctx context.Context, key types.NamespacedName, mutate func(*gammav1alpha1.GammaInstance) error) error {
	return retry.RetryOnConflict(retry.DefaultRetry, func() error {
		fresh := &gammav1alpha1.GammaInstance{}
		if err := r.Get(ctx, key, fresh); err != nil {
			return err
		}
		if err := mutate(fresh); err != nil {
			return err
		}
		return r.Status().Update(ctx, fresh)
	})
}

// setFailedStatus records a permanent configuration error: the CR status is
// set to Failed and reconciliation stops (D11). The error is deliberately NOT
// returned to controller-runtime — requeueing with backoff can never fix an
// invalid spec; a new reconcile is triggered when the spec changes.
func (r *GammaInstanceReconciler) setFailedStatus(ctx context.Context, instance *gammav1alpha1.GammaInstance, resource string, err error) (ctrl.Result, error) {
	logger := log.FromContext(ctx)
	logger.Error(err, "permanent configuration error", "resource", resource)

	key := types.NamespacedName{Name: instance.Name, Namespace: instance.Namespace}
	statusErr := r.updateStatusWithRetry(ctx, key, func(fresh *gammav1alpha1.GammaInstance) error {
		fresh.Status.Phase = "Failed"
		fresh.Status.ObservedGeneration = fresh.Generation
		meta.SetStatusCondition(&fresh.Status.Conditions, metav1.Condition{
			Type:               resource + "Ready",
			Status:             metav1.ConditionFalse,
			Reason:             "ReconcileFailed",
			Message:            err.Error(),
			LastTransitionTime: metav1.Now(),
		})
		return nil
	})
	if statusErr != nil {
		logger.Error(statusErr, "failed to update status after failure")
	}
	return ctrl.Result{}, nil
}

// transientError handles child-resource reconcile failures as transient: the
// phase is left unchanged (an apiserver hiccup or conflict is not a Failed
// deployment), a condition records the error, and the error is returned so
// controller-runtime requeues with exponential backoff (D11).
func (r *GammaInstanceReconciler) transientError(ctx context.Context, instance *gammav1alpha1.GammaInstance, resource string, err error) (ctrl.Result, error) {
	logger := log.FromContext(ctx)
	logger.Error(err, "transient error reconciling resource, will retry", "resource", resource)

	key := types.NamespacedName{Name: instance.Name, Namespace: instance.Namespace}
	if statusErr := r.updateStatusWithRetry(ctx, key, func(fresh *gammav1alpha1.GammaInstance) error {
		meta.SetStatusCondition(&fresh.Status.Conditions, metav1.Condition{
			Type:               resource + "Ready",
			Status:             metav1.ConditionFalse,
			Reason:             "ReconcileError",
			Message:            err.Error(),
			LastTransitionTime: metav1.Now(),
		})
		return nil
	}); statusErr != nil {
		logger.Error(statusErr, "failed to record transient error condition")
	}
	return ctrl.Result{}, err
}

// finalizeInstance cleans up resources that owner-reference garbage collection
// cannot reach: the PVCs the Redis StatefulSet materializes from its
// VolumeClaimTemplates belong to the StatefulSet, not to the GammaInstance,
// and would otherwise be left behind on instance deletion (D13). They are
// named "<claimTemplateName>-<statefulSetName>-<ordinal>".
func (r *GammaInstanceReconciler) finalizeInstance(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	logger := log.FromContext(ctx)

	pvcList := &corev1.PersistentVolumeClaimList{}
	if err := r.List(ctx, pvcList, client.InNamespace(instance.Namespace)); err != nil {
		return fmt.Errorf("listing PVCs for finalizer cleanup: %w", err)
	}
	prefix := fmt.Sprintf("data-%s-", redisName(instance))
	for i := range pvcList.Items {
		pvc := &pvcList.Items[i]
		if !strings.HasPrefix(pvc.Name, prefix) {
			continue
		}
		if err := r.deleteResource(ctx, pvc); err != nil {
			return fmt.Errorf("deleting leftover redis PVC %s: %w", pvc.Name, err)
		}
		logger.Info("deleted leftover redis PVC", "pvc", pvc.Name)
	}

	// INF-18: the operator's namespaced RoleBinding is not owner-referenced
	// (so foreground cascading deletion cannot remove it while the PVC
	// cleanup above still needs it); delete it last, explicitly.
	if err := r.deleteOperatorRoleBinding(ctx, instance); err != nil {
		return fmt.Errorf("deleting operator rolebinding: %w", err)
	}
	return nil
}

// updateStatus aggregates the status of all child resources and sets the phase.
// The aggregation runs against a freshly fetched instance under
// RetryOnConflict (D12).
func (r *GammaInstanceReconciler) updateStatus(ctx context.Context, instance *gammav1alpha1.GammaInstance, networking networkingOutcome) error {
	key := types.NamespacedName{Name: instance.Name, Namespace: instance.Namespace}
	return r.updateStatusWithRetry(ctx, key, func(fresh *gammav1alpha1.GammaInstance) error {
		if err := r.updateServerStatus(ctx, fresh); err != nil {
			return err
		}
		if err := r.updateClientStatus(ctx, fresh); err != nil {
			return err
		}
		if err := r.updateRedisStatus(ctx, fresh); err != nil {
			return err
		}
		if err := r.updateObjectStoreStatus(ctx, fresh); err != nil {
			return err
		}
		if err := r.updateNetworkingStatus(ctx, fresh, networking); err != nil {
			return err
		}

		// Conditions written by operators that still deployed the TTS API,
		// worker and a TTS-owned object store; nothing sets them any more.
		for _, legacy := range []string{"TTSDependenciesReady", "TTSAPIReady", "TTSWorkerReady", "TTSReady", "TTSObjectStoreReady"} {
			removeCondition(&fresh.Status.Conditions, legacy)
		}

		// INF-11: updateStatus only runs after every reconcile step
		// succeeded, so any error condition left by an earlier transientError
		// (Reason ReconcileError) or setFailedStatus (Reason ReconcileFailed)
		// is stale — drop it instead of reporting a recovered resource as
		// failing forever.
		clearRecoveredErrorConditions(&fresh.Status.Conditions)

		fresh.Status.Phase = computePhase(fresh)
		fresh.Status.ObservedGeneration = fresh.Generation
		return nil
	})
}

// clearRecoveredErrorConditions removes error conditions recorded by
// transientError / setFailedStatus (INF-11).
func clearRecoveredErrorConditions(conditions *[]metav1.Condition) {
	if conditions == nil {
		return
	}
	filtered := make([]metav1.Condition, 0, len(*conditions))
	for _, condition := range *conditions {
		if condition.Reason == "ReconcileError" || condition.Reason == "ReconcileFailed" {
			continue
		}
		filtered = append(filtered, condition)
	}
	*conditions = filtered
}

func (r *GammaInstanceReconciler) updateServerStatus(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	name := serverName(instance)
	var readyReplicas int32
	var err error
	if usesPerPodRouting(instance) {
		sts := &appsv1.StatefulSet{}
		err = r.Get(ctx, types.NamespacedName{Name: name, Namespace: instance.Namespace}, sts)
		readyReplicas = sts.Status.ReadyReplicas
	} else {
		deploy := &appsv1.Deployment{}
		err = r.Get(ctx, types.NamespacedName{Name: name, Namespace: instance.Namespace}, deploy)
		readyReplicas = deploy.Status.ReadyReplicas
	}
	wanted := capServerReplicas(instance, instance.Spec.Server.ServerReplicas())
	if usesPerPodRouting(instance) {
		wanted = perPodServerReplicas(instance, wanted)
	}
	if err != nil {
		if !errors.IsNotFound(err) {
			return err
		}
		instance.Status.ServerReadyReplicas = 0
		instance.Status.ServerEndpoint = ""
		meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
			Type:               "ServerReady",
			Status:             metav1.ConditionFalse,
			Reason:             "DeploymentMissing",
			Message:            "server deployment not found",
			LastTransitionTime: metav1.Now(),
		})
		return nil
	}

	instance.Status.ServerReadyReplicas = readyReplicas
	instance.Status.ServerEndpoint = serviceEndpoint(instance, name, instance.Spec.Server.ServerPort())
	meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
		Type:               "ServerReady",
		Status:             conditionStatus(readyReplicas >= wanted),
		Reason:             "DeploymentStatus",
		Message:            fmt.Sprintf("%d/%d replicas ready", readyReplicas, wanted),
		LastTransitionTime: metav1.Now(),
	})

	return nil
}

func (r *GammaInstanceReconciler) updateClientStatus(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	deploy := &appsv1.Deployment{}
	name := clientName(instance)
	err := r.Get(ctx, types.NamespacedName{Name: name, Namespace: instance.Namespace}, deploy)
	if err != nil {
		if !errors.IsNotFound(err) {
			return err
		}
		instance.Status.ClientReadyReplicas = 0
		instance.Status.ClientEndpoint = ""
		meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
			Type:               "ClientReady",
			Status:             metav1.ConditionFalse,
			Reason:             "DeploymentMissing",
			Message:            "client deployment not found",
			LastTransitionTime: metav1.Now(),
		})
		return nil
	}

	instance.Status.ClientReadyReplicas = deploy.Status.ReadyReplicas
	instance.Status.ClientEndpoint = serviceEndpoint(instance, name, 80)
	meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
		Type:               "ClientReady",
		Status:             conditionStatus(deploy.Status.ReadyReplicas >= instance.Spec.Client.ClientReplicas()),
		Reason:             "DeploymentStatus",
		Message:            fmt.Sprintf("%d/%d replicas ready", deploy.Status.ReadyReplicas, instance.Spec.Client.ClientReplicas()),
		LastTransitionTime: metav1.Now(),
	})

	return nil
}

func (r *GammaInstanceReconciler) updateRedisStatus(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	if !instance.Spec.Redis.IsRedisEnabled() {
		instance.Status.RedisReady = false
		instance.Status.RedisEndpoint = ""
		removeCondition(&instance.Status.Conditions, "RedisReady")
		return nil
	}

	redisSts := &appsv1.StatefulSet{}
	name := redisName(instance)
	err := r.Get(ctx, types.NamespacedName{Name: name, Namespace: instance.Namespace}, redisSts)
	if err != nil {
		if !errors.IsNotFound(err) {
			return err
		}
		instance.Status.RedisReady = false
		instance.Status.RedisEndpoint = ""
		meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
			Type:               "RedisReady",
			Status:             metav1.ConditionFalse,
			Reason:             "StatefulSetMissing",
			Message:            "redis statefulset not found",
			LastTransitionTime: metav1.Now(),
		})
		return nil
	}

	instance.Status.RedisReady = redisSts.Status.ReadyReplicas > 0
	instance.Status.RedisEndpoint = serviceEndpoint(instance, name, 6379)
	meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
		Type:               "RedisReady",
		Status:             conditionStatus(redisSts.Status.ReadyReplicas > 0),
		Reason:             "StatefulSetStatus",
		Message:            fmt.Sprintf("%d/1 replicas ready", redisSts.Status.ReadyReplicas),
		LastTransitionTime: metav1.Now(),
	})

	return nil
}

// updateObjectStoreStatus reports the object store the server uses. Only the
// in-cluster SeaweedFS has a readiness to report; an external service is not
// probed by the operator (status.objectStoreEndpoint still names it).
func (r *GammaInstanceReconciler) updateObjectStoreStatus(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	if !deploysObjectStore(instance) {
		instance.Status.ObjectStoreReady = false
		instance.Status.ObjectStoreEndpoint = ""
		if usesObjectStore(instance) {
			instance.Status.ObjectStoreEndpoint = instance.Spec.ObjectStore.External.Endpoint
		}
		removeCondition(&instance.Status.Conditions, "ObjectStoreReady")
		return nil
	}

	deploy := &appsv1.Deployment{}
	name := objectStoreName(instance)
	if err := r.Get(ctx, types.NamespacedName{Name: name, Namespace: instance.Namespace}, deploy); err != nil {
		if !errors.IsNotFound(err) {
			return err
		}
		instance.Status.ObjectStoreReady = false
		instance.Status.ObjectStoreEndpoint = ""
		meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
			Type:               "ObjectStoreReady",
			Status:             metav1.ConditionFalse,
			Reason:             "DeploymentMissing",
			Message:            "object store deployment not found",
			LastTransitionTime: metav1.Now(),
		})
		return nil
	}

	instance.Status.ObjectStoreReady = deploy.Status.ReadyReplicas > 0
	instance.Status.ObjectStoreEndpoint = objectStoreServiceEndpoint(instance)
	meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
		Type:               "ObjectStoreReady",
		Status:             conditionStatus(deploy.Status.ReadyReplicas > 0),
		Reason:             "DeploymentStatus",
		Message:            fmt.Sprintf("%d/1 replicas ready", deploy.Status.ReadyReplicas),
		LastTransitionTime: metav1.Now(),
	})
	return nil
}

// computePhase determines the overall deployment phase.
func computePhase(instance *gammav1alpha1.GammaInstance) string {
	serverReady := instance.Status.ServerReadyReplicas >= instance.Spec.Server.ServerReplicas()
	clientReady := instance.Status.ClientReadyReplicas >= instance.Spec.Client.ClientReplicas()
	redisReady := !instance.Spec.Redis.IsRedisEnabled() || instance.Status.RedisReady
	// An external object store is not the operator's to wait for.
	objectStoreReady := !deploysObjectStore(instance) || instance.Status.ObjectStoreReady

	if serverReady && clientReady && redisReady && objectStoreReady {
		// Running pods nobody can reach (no tunnel connection, a Gateway that
		// rejects the route or no Gateway API) are not a working instance.
		if meta.IsStatusConditionFalse(instance.Status.Conditions, networkingReadyCondition) {
			return "Degraded"
		}
		return "Running"
	}

	if instance.Status.ServerReadyReplicas > 0 ||
		instance.Status.ClientReadyReplicas > 0 ||
		(instance.Spec.Redis.IsRedisEnabled() && instance.Status.RedisReady) ||
		(deploysObjectStore(instance) && instance.Status.ObjectStoreReady) {
		return "Degraded"
	}

	return "Deploying"
}

func conditionStatus(ready bool) metav1.ConditionStatus {
	if ready {
		return metav1.ConditionTrue
	}
	return metav1.ConditionFalse
}

// removeCondition drops the condition with the given type. It builds a new
// backing array instead of filtering in place via [:0] aliasing (D14) — the
// in-place form leaves the removed element's memory reachable through the
// shared array and can corrupt a slice that is appended to elsewhere.
func removeCondition(conditions *[]metav1.Condition, conditionType string) {
	if conditions == nil {
		return
	}
	filtered := make([]metav1.Condition, 0, len(*conditions))
	for _, condition := range *conditions {
		if condition.Type != conditionType {
			filtered = append(filtered, condition)
		}
	}
	*conditions = filtered
}

// labelsForComponent returns the standard labels for a managed resource.
func labelsForComponent(instance *gammav1alpha1.GammaInstance, component string) map[string]string {
	return map[string]string{
		"app.kubernetes.io/name":       "gamma",
		"app.kubernetes.io/instance":   instance.Name,
		"app.kubernetes.io/component":  component,
		"app.kubernetes.io/managed-by": "gamma-operator",
		"gamma.io/instance":            instance.Name,
	}
}

// selectorLabelsForComponent returns the labels used in pod selectors.
func selectorLabelsForComponent(instance *gammav1alpha1.GammaInstance, component string) map[string]string {
	return map[string]string{
		"app.kubernetes.io/name":      "gamma",
		"app.kubernetes.io/instance":  instance.Name,
		"app.kubernetes.io/component": component,
	}
}

func serverName(instance *gammav1alpha1.GammaInstance) string {
	return fmt.Sprintf("%s-server", instance.Name)
}

func clientName(instance *gammav1alpha1.GammaInstance) string {
	return fmt.Sprintf("%s-client", instance.Name)
}

func redisName(instance *gammav1alpha1.GammaInstance) string {
	return fmt.Sprintf("%s-redis", instance.Name)
}

func objectStoreName(instance *gammav1alpha1.GammaInstance) string {
	return fmt.Sprintf("%s-object-store", instance.Name)
}

func objectStorePVCName(instance *gammav1alpha1.GammaInstance) string {
	return fmt.Sprintf("%s-object-store-data", instance.Name)
}

func serviceEndpoint(instance *gammav1alpha1.GammaInstance, serviceName string, port int32) string {
	return fmt.Sprintf("%s.%s.svc.cluster.local:%d", serviceName, instance.Namespace, port)
}

// redisServiceURL builds the Redis connection URL for the instance. When
// password is non-empty it is embedded (URL-encoded) so D2 auth is enforced
// end-to-end: clients that connect via REDIS_URL authenticate automatically.
func redisServiceURL(instance *gammav1alpha1.GammaInstance, password string) string {
	host := serviceEndpoint(instance, redisName(instance), 6379)
	if password == "" {
		return fmt.Sprintf("redis://%s/0", host)
	}
	return fmt.Sprintf("redis://:%s@%s/0", url.QueryEscape(password), host)
}

func objectStoreServiceEndpoint(instance *gammav1alpha1.GammaInstance) string {
	return serviceEndpoint(instance, objectStoreName(instance), instance.Spec.ObjectStore.Ports.APIPort())
}

// usesObjectStore reports whether the server stores clips in the object
// store: Audio Overlay clip storage, or News Broadcast clip storage with a
// speech engine configured.
func usesObjectStore(instance *gammav1alpha1.GammaInstance) bool {
	return instance.Spec.AudioOverlay.UsesObjectStore() || instance.Spec.TTS.UsesObjectStore()
}

// deploysObjectStore reports whether the operator runs SeaweedFS in the
// cluster: something uses the object store and it is not external.
func deploysObjectStore(instance *gammav1alpha1.GammaInstance) bool {
	return usesObjectStore(instance) && !instance.Spec.ObjectStore.IsExternal()
}

// createOrUpdate is a helper that wraps controllerutil.CreateOrUpdate with owner references.
func (r *GammaInstanceReconciler) createOrUpdate(ctx context.Context, instance *gammav1alpha1.GammaInstance, obj client.Object, mutate func() error) error {
	if err := controllerutil.SetControllerReference(instance, obj, r.Scheme); err != nil {
		return fmt.Errorf("setting controller reference: %w", err)
	}
	_, err := controllerutil.CreateOrUpdate(ctx, r.Client, obj, mutate)
	return err
}

// applyServiceSpec replaces svc.Spec with desired while preserving apiserver-allocated
// immutable fields (ClusterIP, ClusterIPs, IPFamilies). Reconcile mutators that build a
// fresh ServiceSpec must go through this helper: on the second reconcile the live Service
// already carries the apiserver-allocated clusterIP, and wholesale-replacing the spec
// with a zero-valued ClusterIP makes the apiserver reject the update with
// "spec.clusterIP: field is immutable", wedging the instance in Phase=Failed forever (D39).
// A non-empty desired ClusterIP (e.g. corev1.ClusterIPNone for headless Services) is
// honored as-is; only an unset desired field inherits the previously allocated value.
func applyServiceSpec(svc *corev1.Service, desired corev1.ServiceSpec) {
	if desired.ClusterIP == "" && svc.Spec.ClusterIP != "" {
		desired.ClusterIP = svc.Spec.ClusterIP
	}
	if len(desired.ClusterIPs) == 0 && len(svc.Spec.ClusterIPs) > 0 {
		desired.ClusterIPs = svc.Spec.ClusterIPs
	}
	if len(desired.IPFamilies) == 0 && len(svc.Spec.IPFamilies) > 0 {
		desired.IPFamilies = svc.Spec.IPFamilies
	}
	svc.Spec = desired
}

func (r *GammaInstanceReconciler) deleteResource(ctx context.Context, obj client.Object) error {
	if err := r.Delete(ctx, obj); err != nil && !errors.IsNotFound(err) {
		return err
	}
	return nil
}

type clientObjectKey struct {
	name   string
	object client.Object
}

// getAndDelete deletes the named object in the instance's namespace if it
// exists AND is controlled by this instance. INF-15: cleanup paths address
// objects by a derived name only; without the ownership check, disabling a
// feature deleted any same-named object a user (or another instance) owned.
func (r *GammaInstanceReconciler) getAndDelete(ctx context.Context, instance *gammav1alpha1.GammaInstance, item clientObjectKey) error {
	err := r.Get(ctx, types.NamespacedName{Name: item.name, Namespace: instance.Namespace}, item.object)
	if errors.IsNotFound(err) {
		return nil
	}
	if err != nil {
		return err
	}
	if !metav1.IsControlledBy(item.object, instance) {
		log.FromContext(ctx).Info("skipping cleanup of object not controlled by this instance",
			"kind", fmt.Sprintf("%T", item.object), "name", item.name)
		return nil
	}
	return r.deleteResource(ctx, item.object)
}

// SetupWithManager sets up the controller with the Manager.
func (r *GammaInstanceReconciler) SetupWithManager(mgr ctrl.Manager) error {
	builder := ctrl.NewControllerManagedBy(mgr).
		For(&gammav1alpha1.GammaInstance{}).
		Owns(&appsv1.Deployment{}).
		Owns(&appsv1.StatefulSet{}).
		Owns(&corev1.Service{}).
		Owns(&corev1.ConfigMap{}).
		Owns(&corev1.PersistentVolumeClaim{}).
		// INF-13: a deleted/rotated credential Secret is regenerated (and the
		// auth checksum rolls the consumers) immediately, not on the next
		// periodic requeue. The Secret informer is label-filtered to
		// operator-managed Secrets in cmd/main.go (INF-09).
		Owns(&corev1.Secret{}).
		Owns(&networkingv1.Ingress{}).
		Owns(&networkingv1.NetworkPolicy{}).
		Owns(&autoscalingv2.HorizontalPodAutoscaler{}).
		Owns(&policyv1.PodDisruptionBudget{})
	// Watch HTTPRoutes only when the cluster has the Gateway API: a watch on
	// a missing kind would keep the manager from starting. Without it (or
	// with CRDs installed after the operator started), the periodic requeue
	// still reconciles them.
	if _, err := mgr.GetRESTMapper().RESTMapping(httpRouteGVK.GroupKind(), httpRouteGVK.Version); err == nil {
		route := &unstructured.Unstructured{}
		route.SetGroupVersionKind(httpRouteGVK)
		builder = builder.Owns(route)
	}
	return builder.Complete(r)
}
