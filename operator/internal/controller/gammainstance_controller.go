package controller

import (
	"context"
	"fmt"
	"net/url"
	"time"

	appsv1 "k8s.io/api/apps/v1"
	autoscalingv2 "k8s.io/api/autoscaling/v2"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	"k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/controller/controllerutil"
	"sigs.k8s.io/controller-runtime/pkg/log"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// GammaInstanceReconciler reconciles a GammaInstance object.
type GammaInstanceReconciler struct {
	client.Client
	Scheme *runtime.Scheme
}

// +kubebuilder:rbac:groups=gamma.io,resources=gammainstances,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=gamma.io,resources=gammainstances/status,verbs=get;update;patch
// +kubebuilder:rbac:groups=gamma.io,resources=gammainstances/finalizers,verbs=update
// +kubebuilder:rbac:groups=apps,resources=deployments;statefulsets,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=services;configmaps;persistentvolumeclaims,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=secrets,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups="",resources=events,verbs=create;patch
// +kubebuilder:rbac:groups=autoscaling,resources=horizontalpodautoscalers,verbs=get;list;watch;create;update;patch;delete
// +kubebuilder:rbac:groups=networking.k8s.io,resources=ingresses,verbs=get;list;watch;create;update;patch;delete

// Reconcile performs a single reconciliation loop for a GammaInstance CR.
func (r *GammaInstanceReconciler) Reconcile(ctx context.Context, req ctrl.Request) (ctrl.Result, error) {
	logger := log.FromContext(ctx)
	requeueSoon := false

	instance := &gammav1alpha1.GammaInstance{}
	if err := r.Get(ctx, req.NamespacedName, instance); err != nil {
		if errors.IsNotFound(err) {
			logger.Info("GammaInstance resource not found, likely deleted")
			return ctrl.Result{}, nil
		}
		return ctrl.Result{}, err
	}

	if instance.Spec.Server.ServerReplicas() > 1 && !hasColyseusProxy(instance) {
		return r.setFailedStatus(ctx, instance, "ServerReplicas", fmt.Errorf(
			"spec.server.replicas must be 1 unless a @colyseus/proxy layer is deployed; "+
				"Colyseus rooms live in local memory and multiple replicas cause "+
				"'seat reservation expired' errors. Set the gamma.io/colyseus-proxy "+
				"annotation on spec.server.annotations to opt into multi-replica (got %d)",
			instance.Spec.Server.ServerReplicas()))
	}

	if instance.Status.Phase == "" || instance.Status.Phase == "Pending" {
		instance.Status.Phase = "Deploying"
		if err := r.Status().Update(ctx, instance); err != nil {
			logger.Error(err, "failed to update status to Deploying")
			return ctrl.Result{}, err
		}
	}

	if instance.Spec.TTS.IsTTSEnabled() {
		if !instance.Spec.Redis.IsRedisEnabled() {
			return r.setFailedStatus(ctx, instance, "TTSDependencies", fmt.Errorf("spec.tts.enabled=true requires spec.redis.enabled=true"))
		}
		meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
			Type:               "TTSDependenciesReady",
			Status:             metav1.ConditionTrue,
			Reason:             "DependenciesSatisfied",
			Message:            "Redis is enabled for TTS",
			LastTransitionTime: metav1.Now(),
		})
	} else {
		removeCondition(&instance.Status.Conditions, "TTSDependenciesReady")
	}

	// Step 1: Reconcile Redis (if enabled).
	if instance.Spec.Redis.IsRedisEnabled() {
		// D2: provision an auth password before anything references it so the
		// StatefulSet and the server/TTS env can embed it in the same pass.
		if err := r.reconcileRedisAuthSecret(ctx, instance); err != nil {
			return r.setFailedStatus(ctx, instance, "RedisAuthSecret", err)
		}
		if err := r.reconcileRedisConfigMap(ctx, instance); err != nil {
			return r.setFailedStatus(ctx, instance, "RedisConfigMap", err)
		}
		if err := r.reconcileRedisStatefulSet(ctx, instance); err != nil {
			return r.setFailedStatus(ctx, instance, "RedisStatefulSet", err)
		}
		if err := r.reconcileRedisService(ctx, instance); err != nil {
			return r.setFailedStatus(ctx, instance, "RedisService", err)
		}
	}

	// Step 2: Reconcile News Broadcast TTS stack.
	if usesSharedObjectStore(instance) {
		// D1: generate random object-store credentials (when no user SecretRef)
		// before the SeaweedFS deployment and its clients reference them.
		if err := r.reconcileObjectStoreAuthSecret(ctx, instance); err != nil {
			return r.setFailedStatus(ctx, instance, "TTSObjectStoreAuthSecret", err)
		}
		if err := r.reconcileObjectStorePVC(ctx, instance); err != nil {
			return r.setFailedStatus(ctx, instance, "TTSObjectStorePVC", err)
		}
		if err := r.reconcileObjectStoreService(ctx, instance); err != nil {
			return r.setFailedStatus(ctx, instance, "TTSObjectStoreService", err)
		}
		if err := r.reconcileObjectStoreDeployment(ctx, instance); err != nil {
			return r.setFailedStatus(ctx, instance, "TTSObjectStoreDeployment", err)
		}
	} else {
		if err := r.cleanupSharedObjectStore(ctx, instance); err != nil {
			logger.Error(err, "failed to cleanup shared object store resources")
		}
	}

	if instance.Spec.TTS.IsTTSEnabled() {
		// Gate API and worker creation on object store readiness.
		objectStoreDeploy := &appsv1.Deployment{}
		objectStoreErr := r.Get(ctx, types.NamespacedName{Name: ttsObjectStoreName(instance), Namespace: instance.Namespace}, objectStoreDeploy)
		if objectStoreErr != nil {
			if !errors.IsNotFound(objectStoreErr) {
				return r.setFailedStatus(ctx, instance, "TTSObjectStoreCheck", objectStoreErr)
			}
			logger.Info("TTS object store deployment not found yet, skipping API and worker", "deployment", ttsObjectStoreName(instance))
			requeueSoon = true
		} else if objectStoreDeploy.Status.ReadyReplicas == 0 {
			logger.Info("TTS object store deployment not ready yet, skipping API and worker", "deployment", ttsObjectStoreName(instance), "readyReplicas", objectStoreDeploy.Status.ReadyReplicas)
			requeueSoon = true
		} else {
			if err := r.reconcileTTSAPIService(ctx, instance); err != nil {
				return r.setFailedStatus(ctx, instance, "TTSAPIService", err)
			}
			if err := r.reconcileTTSAPIDeployment(ctx, instance); err != nil {
				return r.setFailedStatus(ctx, instance, "TTSAPIDeployment", err)
			}
			if err := r.reconcileTTSWorkerDeployment(ctx, instance); err != nil {
				return r.setFailedStatus(ctx, instance, "TTSWorkerDeployment", err)
			}
		}
	} else {
		if err := r.cleanupTTS(ctx, instance); err != nil {
			logger.Error(err, "failed to cleanup TTS resources")
		}
	}

	// Step 3: Reconcile Server.
	if err := r.reconcileServerDeployment(ctx, instance); err != nil {
		return r.setFailedStatus(ctx, instance, "ServerDeployment", err)
	}
	if err := r.reconcileServerService(ctx, instance); err != nil {
		return r.setFailedStatus(ctx, instance, "ServerService", err)
	}

	// Step 4: Reconcile Client.
	if err := r.reconcileClientDeployment(ctx, instance); err != nil {
		return r.setFailedStatus(ctx, instance, "ClientDeployment", err)
	}
	if err := r.reconcileClientService(ctx, instance); err != nil {
		return r.setFailedStatus(ctx, instance, "ClientService", err)
	}

	// Step 5: Reconcile Ingress.
	if instance.Spec.Networking.Ingress.Enabled {
		if err := r.reconcileIngress(ctx, instance); err != nil {
			return r.setFailedStatus(ctx, instance, "Ingress", err)
		}
	} else {
		if err := r.cleanupIngress(ctx, instance); err != nil {
			logger.Error(err, "failed to cleanup Ingress")
		}
	}

	// Step 6: Reconcile HPA.
	if instance.Spec.Autoscaling != nil && instance.Spec.Autoscaling.Enabled {
		if err := r.reconcileHPA(ctx, instance); err != nil {
			return r.setFailedStatus(ctx, instance, "HPA", err)
		}
	} else {
		if err := r.cleanupHPA(ctx, instance); err != nil {
			logger.Error(err, "failed to cleanup HPA")
		}
	}

	// Step 7: Update status.
	if err := r.updateStatus(ctx, instance); err != nil {
		logger.Error(err, "failed to update status")
		return ctrl.Result{}, err
	}

	if requeueSoon {
		return ctrl.Result{RequeueAfter: 10 * time.Second}, nil
	}
	return ctrl.Result{RequeueAfter: 30 * time.Second}, nil
}

// setFailedStatus updates the CR status to Failed and returns an error result.
func (r *GammaInstanceReconciler) setFailedStatus(ctx context.Context, instance *gammav1alpha1.GammaInstance, resource string, err error) (ctrl.Result, error) {
	logger := log.FromContext(ctx)
	logger.Error(err, "failed to reconcile resource", "resource", resource)

	instance.Status.Phase = "Failed"
	instance.Status.ObservedGeneration = instance.Generation
	meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
		Type:               resource + "Ready",
		Status:             metav1.ConditionFalse,
		Reason:             "ReconcileFailed",
		Message:            err.Error(),
		LastTransitionTime: metav1.Now(),
	})
	if statusErr := r.Status().Update(ctx, instance); statusErr != nil {
		logger.Error(statusErr, "failed to update status after failure")
	}
	return ctrl.Result{}, err
}

// updateStatus aggregates the status of all child resources and sets the phase.
func (r *GammaInstanceReconciler) updateStatus(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	if err := r.updateServerStatus(ctx, instance); err != nil {
		return err
	}
	if err := r.updateClientStatus(ctx, instance); err != nil {
		return err
	}
	if err := r.updateRedisStatus(ctx, instance); err != nil {
		return err
	}
	if err := r.updateTTSStatus(ctx, instance); err != nil {
		return err
	}

	instance.Status.Phase = computePhase(instance)
	instance.Status.ObservedGeneration = instance.Generation

	return r.Status().Update(ctx, instance)
}

func (r *GammaInstanceReconciler) updateServerStatus(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	deploy := &appsv1.Deployment{}
	name := serverName(instance)
	err := r.Get(ctx, types.NamespacedName{Name: name, Namespace: instance.Namespace}, deploy)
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

	instance.Status.ServerReadyReplicas = deploy.Status.ReadyReplicas
	instance.Status.ServerEndpoint = serviceEndpoint(instance, name, instance.Spec.Server.ServerPort())
	meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
		Type:               "ServerReady",
		Status:             conditionStatus(deploy.Status.ReadyReplicas >= instance.Spec.Server.ServerReplicas()),
		Reason:             "DeploymentStatus",
		Message:            fmt.Sprintf("%d/%d replicas ready", deploy.Status.ReadyReplicas, instance.Spec.Server.ServerReplicas()),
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

func (r *GammaInstanceReconciler) updateTTSStatus(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	if usesSharedObjectStore(instance) {
		objectStoreDeploy := &appsv1.Deployment{}
		objectStoreName := ttsObjectStoreName(instance)
		objectStoreErr := r.Get(ctx, types.NamespacedName{Name: objectStoreName, Namespace: instance.Namespace}, objectStoreDeploy)
		if objectStoreErr != nil {
			if !errors.IsNotFound(objectStoreErr) {
				return objectStoreErr
			}
			instance.Status.TTSObjectStoreReady = false
			instance.Status.TTSObjectStoreEndpoint = ""
			instance.Status.TTSObjectStoreConsoleEndpoint = ""
			meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
				Type:               "TTSObjectStoreReady",
				Status:             metav1.ConditionFalse,
				Reason:             "DeploymentMissing",
				Message:            "tts object store deployment not found",
				LastTransitionTime: metav1.Now(),
			})
		} else {
			instance.Status.TTSObjectStoreReady = objectStoreDeploy.Status.ReadyReplicas > 0
			instance.Status.TTSObjectStoreEndpoint = serviceEndpoint(instance, objectStoreName, instance.Spec.TTS.ObjectStore.Ports.APIPort())
			instance.Status.TTSObjectStoreConsoleEndpoint = serviceEndpoint(instance, objectStoreName, instance.Spec.TTS.ObjectStore.Ports.ConsolePort())
			meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
				Type:               "TTSObjectStoreReady",
				Status:             conditionStatus(objectStoreDeploy.Status.ReadyReplicas > 0),
				Reason:             "DeploymentStatus",
				Message:            fmt.Sprintf("%d/1 replicas ready", objectStoreDeploy.Status.ReadyReplicas),
				LastTransitionTime: metav1.Now(),
			})
		}
	} else {
		instance.Status.TTSObjectStoreReady = false
		instance.Status.TTSObjectStoreEndpoint = ""
		instance.Status.TTSObjectStoreConsoleEndpoint = ""
		removeCondition(&instance.Status.Conditions, "TTSObjectStoreReady")
	}

	if !instance.Spec.TTS.IsTTSEnabled() {
		instance.Status.TTSReady = false
		instance.Status.TTSAPIReadyReplicas = 0
		instance.Status.TTSWorkerReadyReplicas = 0
		instance.Status.TTSAPIEndpoint = ""
		removeCondition(&instance.Status.Conditions, "TTSAPIReady")
		removeCondition(&instance.Status.Conditions, "TTSWorkerReady")
		removeCondition(&instance.Status.Conditions, "TTSReady")
		return nil
	}

	apiDeploy := &appsv1.Deployment{}
	apiName := ttsAPIName(instance)
	apiErr := r.Get(ctx, types.NamespacedName{Name: apiName, Namespace: instance.Namespace}, apiDeploy)
	if apiErr != nil {
		if !errors.IsNotFound(apiErr) {
			return apiErr
		}
		instance.Status.TTSAPIReadyReplicas = 0
		instance.Status.TTSAPIEndpoint = ""
		meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
			Type:               "TTSAPIReady",
			Status:             metav1.ConditionFalse,
			Reason:             "DeploymentMissing",
			Message:            "tts api deployment not found",
			LastTransitionTime: metav1.Now(),
		})
	} else {
		instance.Status.TTSAPIReadyReplicas = apiDeploy.Status.ReadyReplicas
		instance.Status.TTSAPIEndpoint = serviceURL(instance, apiName, instance.Spec.TTS.API.APIPort(), "http")
		meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
			Type:               "TTSAPIReady",
			Status:             conditionStatus(apiDeploy.Status.ReadyReplicas >= instance.Spec.TTS.API.APIReplicas()),
			Reason:             "DeploymentStatus",
			Message:            fmt.Sprintf("%d/%d replicas ready", apiDeploy.Status.ReadyReplicas, instance.Spec.TTS.API.APIReplicas()),
			LastTransitionTime: metav1.Now(),
		})
	}

	workerDeploy := &appsv1.Deployment{}
	workerName := ttsWorkerName(instance)
	workerErr := r.Get(ctx, types.NamespacedName{Name: workerName, Namespace: instance.Namespace}, workerDeploy)
	if workerErr != nil {
		if !errors.IsNotFound(workerErr) {
			return workerErr
		}
		instance.Status.TTSWorkerReadyReplicas = 0
		meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
			Type:               "TTSWorkerReady",
			Status:             metav1.ConditionFalse,
			Reason:             "DeploymentMissing",
			Message:            "tts worker deployment not found",
			LastTransitionTime: metav1.Now(),
		})
	} else {
		instance.Status.TTSWorkerReadyReplicas = workerDeploy.Status.ReadyReplicas
		meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
			Type:               "TTSWorkerReady",
			Status:             conditionStatus(workerDeploy.Status.ReadyReplicas >= instance.Spec.TTS.Worker.WorkerReplicas()),
			Reason:             "DeploymentStatus",
			Message:            fmt.Sprintf("%d/%d replicas ready", workerDeploy.Status.ReadyReplicas, instance.Spec.TTS.Worker.WorkerReplicas()),
			LastTransitionTime: metav1.Now(),
		})
	}

	instance.Status.TTSReady = instance.Status.TTSAPIReadyReplicas >= instance.Spec.TTS.API.APIReplicas() &&
		instance.Status.TTSWorkerReadyReplicas >= instance.Spec.TTS.Worker.WorkerReplicas() &&
		instance.Status.TTSObjectStoreReady

	meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{
		Type:               "TTSReady",
		Status:             conditionStatus(instance.Status.TTSReady),
		Reason:             "ComponentStatus",
		Message:            fmt.Sprintf("api=%d/%d worker=%d/%d objectStore=%t", instance.Status.TTSAPIReadyReplicas, instance.Spec.TTS.API.APIReplicas(), instance.Status.TTSWorkerReadyReplicas, instance.Spec.TTS.Worker.WorkerReplicas(), instance.Status.TTSObjectStoreReady),
		LastTransitionTime: metav1.Now(),
	})

	return nil
}

// computePhase determines the overall deployment phase.
func computePhase(instance *gammav1alpha1.GammaInstance) string {
	serverReady := instance.Status.ServerReadyReplicas >= instance.Spec.Server.ServerReplicas()
	clientReady := instance.Status.ClientReadyReplicas >= instance.Spec.Client.ClientReplicas()
	redisReady := !instance.Spec.Redis.IsRedisEnabled() || instance.Status.RedisReady
	ttsReady := !instance.Spec.TTS.IsTTSEnabled() || instance.Status.TTSReady
	audioOverlayStoreReady := !instance.Spec.AudioOverlay.UsesObjectStore() || instance.Status.TTSObjectStoreReady

	if serverReady && clientReady && redisReady && ttsReady && audioOverlayStoreReady {
		return "Running"
	}

	if instance.Status.ServerReadyReplicas > 0 ||
		instance.Status.ClientReadyReplicas > 0 ||
		(instance.Spec.Redis.IsRedisEnabled() && instance.Status.RedisReady) ||
		(instance.Spec.TTS.IsTTSEnabled() && (instance.Status.TTSAPIReadyReplicas > 0 || instance.Status.TTSWorkerReadyReplicas > 0 || instance.Status.TTSObjectStoreReady)) ||
		(instance.Spec.AudioOverlay.UsesObjectStore() && instance.Status.TTSObjectStoreReady) {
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

func removeCondition(conditions *[]metav1.Condition, conditionType string) {
	if conditions == nil {
		return
	}
	filtered := (*conditions)[:0]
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

func ttsAPIName(instance *gammav1alpha1.GammaInstance) string {
	return fmt.Sprintf("%s-tts-api", instance.Name)
}

func ttsWorkerName(instance *gammav1alpha1.GammaInstance) string {
	return fmt.Sprintf("%s-tts-worker", instance.Name)
}

func ttsObjectStoreName(instance *gammav1alpha1.GammaInstance) string {
	return fmt.Sprintf("%s-tts-object-store", instance.Name)
}

func ttsObjectStorePVCName(instance *gammav1alpha1.GammaInstance) string {
	return fmt.Sprintf("%s-tts-object-store-data", instance.Name)
}

func serviceEndpoint(instance *gammav1alpha1.GammaInstance, serviceName string, port int32) string {
	return fmt.Sprintf("%s.%s.svc.cluster.local:%d", serviceName, instance.Namespace, port)
}

func serviceURL(instance *gammav1alpha1.GammaInstance, serviceName string, port int32, scheme string) string {
	return fmt.Sprintf("%s://%s", scheme, serviceEndpoint(instance, serviceName, port))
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

func ttsAPIServiceURL(instance *gammav1alpha1.GammaInstance) string {
	return serviceURL(instance, ttsAPIName(instance), instance.Spec.TTS.API.APIPort(), "http")
}

func objectStoreServiceEndpoint(instance *gammav1alpha1.GammaInstance) string {
	return serviceEndpoint(instance, ttsObjectStoreName(instance), instance.Spec.TTS.ObjectStore.Ports.APIPort())
}

func usesSharedObjectStore(instance *gammav1alpha1.GammaInstance) bool {
	return instance.Spec.TTS.IsTTSEnabled() || instance.Spec.AudioOverlay.UsesObjectStore()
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

// SetupWithManager sets up the controller with the Manager.
func (r *GammaInstanceReconciler) SetupWithManager(mgr ctrl.Manager) error {
	return ctrl.NewControllerManagedBy(mgr).
		For(&gammav1alpha1.GammaInstance{}).
		Owns(&appsv1.Deployment{}).
		Owns(&appsv1.StatefulSet{}).
		Owns(&corev1.Service{}).
		Owns(&corev1.ConfigMap{}).
		Owns(&corev1.PersistentVolumeClaim{}).
		Owns(&networkingv1.Ingress{}).
		Owns(&autoscalingv2.HorizontalPodAutoscaler{}).
		Complete(r)
}
