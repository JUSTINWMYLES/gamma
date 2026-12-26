package controller

import (
	"context"
	"fmt"
	"net/url"
	"strconv"
	"strings"

	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apimachinery/pkg/util/intstr"
	"sigs.k8s.io/controller-runtime/pkg/client"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// reconcileServerWorkload runs the game server as a Deployment (one pod, or
// several behind a @colyseus/proxy) or, in per-pod routing mode, as a
// StatefulSet. When the mode changes, the old workload is removed only once
// the new one has a ready pod, so the old pods can hand their rooms over to it
// while they drain.
func (r *GammaInstanceReconciler) reconcileServerWorkload(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	if usesPerPodRouting(instance) {
		if err := r.reconcileServerStatefulSet(ctx, instance); err != nil {
			return err
		}
		sts := &appsv1.StatefulSet{}
		if err := r.Get(ctx, types.NamespacedName{Name: serverName(instance), Namespace: instance.Namespace}, sts); err != nil {
			return client.IgnoreNotFound(err)
		}
		if sts.Status.ReadyReplicas < 1 {
			return nil
		}
		return r.getAndDelete(ctx, instance, clientObjectKey{name: serverName(instance), object: &appsv1.Deployment{}})
	}

	if err := r.reconcileServerDeployment(ctx, instance); err != nil {
		return err
	}
	deploy := &appsv1.Deployment{}
	if err := r.Get(ctx, types.NamespacedName{Name: serverName(instance), Namespace: instance.Namespace}, deploy); err != nil {
		return client.IgnoreNotFound(err)
	}
	if deploy.Status.ReadyReplicas < 1 {
		return nil
	}
	return r.getAndDelete(ctx, instance, clientObjectKey{name: serverName(instance), object: &appsv1.StatefulSet{}})
}

// serverAuthChecksum hashes the operator-generated credentials the server
// consumes (Redis URL, in-cluster object-store keys) so the pods roll
// whenever one is rotated (INF-13). User Secrets (the TTS API key, an
// external object store's keys) are never read, so not hashed (INF-09).
func (r *GammaInstanceReconciler) serverAuthChecksum(ctx context.Context, instance *gammav1alpha1.GammaInstance) (string, error) {
	var credentialSecrets []string
	if instance.Spec.Redis.IsRedisEnabled() {
		credentialSecrets = append(credentialSecrets, redisAuthSecretName(instance))
	}
	if usesObjectStore(instance) {
		credentialSecrets = append(credentialSecrets, operatorObjectStoreSecretNames(instance)...)
	}
	return r.authChecksum(ctx, instance, credentialSecrets...)
}

// serverWorkloadAnnotations merges spec.server.annotations into a workload's
// live annotations (D42). INF-02: MERGE them into the live maps instead of
// replacing the maps — wholesale replacement stripped the controllers' own
// keys (`deployment.kubernetes.io/revision`, an endless operator ↔ controller
// update loop) and `kubectl rollout restart`'s pod-template marker (a second,
// operator-triggered rollout). Keys removed from the spec are tracked via
// managedAnnotationsKey and removed from both maps. It returns the workload's
// annotations and the keys it managed before this reconcile.
func serverWorkloadAnnotations(instance *gammav1alpha1.GammaInstance, live map[string]string) (map[string]string, []string) {
	specAnnotations := instance.Spec.Server.Annotations
	previouslyManaged := managedAnnotationKeys(live)
	merged := mergeAnnotations(live, specAnnotations, previouslyManaged...)
	if len(specAnnotations) > 0 {
		if merged == nil {
			merged = map[string]string{}
		}
		merged[managedAnnotationsKey] = managedAnnotationTracker(specAnnotations)
	} else {
		delete(merged, managedAnnotationsKey)
		if len(merged) == 0 {
			merged = nil
		}
	}
	return merged, previouslyManaged
}

// reconcileServerDeployment ensures the server Deployment exists and matches the desired state.
func (r *GammaInstanceReconciler) reconcileServerDeployment(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	serverName := serverName(instance)
	labels := labelsForComponent(instance, "server")
	selectorLabels := selectorLabelsForComponent(instance, "server")
	// Colyseus rooms are pod-local, so a Deployment only runs more than one
	// pod behind a @colyseus/proxy layer; per-pod routing uses the
	// StatefulSet instead (D15).
	replicas := capServerReplicas(instance, instance.Spec.Server.ServerReplicas())

	checksum, err := r.serverAuthChecksum(ctx, instance)
	if err != nil {
		return err
	}

	deploy := &appsv1.Deployment{
		ObjectMeta: metav1.ObjectMeta{
			Name:      serverName,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, deploy, func() error {
		deploy.Labels = labels

		// spec.server.annotations go on both the Deployment and its pod
		// template (D42, INF-02 merge).
		var previouslyManaged []string
		deploy.Annotations, previouslyManaged = serverWorkloadAnnotations(instance, deploy.Annotations)
		podAnnotations := podTemplateAnnotations(deploy.Spec.Template.Annotations, checksum, instance.Spec.Server.Annotations, previouslyManaged...)

		// When autoscaling is active the HPA owns the replica count. INF-06:
		// leaving Replicas nil on an UPDATE does not mean "unchanged" — the
		// apiserver defaults nil to 1, so every reconcile scaled the server
		// back to 1 (and killed the rooms on the other pods). Carry the live
		// value over instead; only a fresh create leaves it nil (→ 1, then the
		// HPA scales it).
		var replicaPtr *int32
		if instance.Spec.Autoscaling == nil || !instance.Spec.Autoscaling.Enabled {
			replicaPtr = &replicas
		} else if deploy.Spec.Replicas != nil {
			live := *deploy.Spec.Replicas
			replicaPtr = &live
		}

		maxUnavailable := intstr.FromInt32(0)
		maxSurge := intstr.FromInt32(1)

		deploy.Spec = appsv1.DeploymentSpec{
			Replicas: replicaPtr,
			Selector: &metav1.LabelSelector{
				MatchLabels: selectorLabels,
			},
			Strategy: appsv1.DeploymentStrategy{
				Type: appsv1.RollingUpdateDeploymentStrategyType,
				RollingUpdate: &appsv1.RollingUpdateDeployment{
					MaxUnavailable: &maxUnavailable,
					MaxSurge:       &maxSurge,
				},
			},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{
					Labels:      labels,
					Annotations: podAnnotations,
				},
				// pod-template-hash: spread each rollout's pods among themselves.
				Spec: serverPodSpec(instance, appsv1.DefaultDeploymentUniqueLabelKey),
			},
		}
		return nil
	})
}

// reconcileServerStatefulSet runs the server as a StatefulSet in per-pod
// routing mode: every pod has a stable name (<instance>-server-<ordinal>), its
// own Service and its own public path (<server URL>/p/<ordinal>), which the
// server advertises to clients as its Colyseus publicAddress. A client always
// reaches the pod that hosts its room, without a proxy in between.
//
// Pods are created in parallel; a rolling update still replaces one pod at a
// time, and the terminating pod hands its rooms to the others as they reach a
// safe point (lobby or results). See docs/deployment-architecture.md.
func (r *GammaInstanceReconciler) reconcileServerStatefulSet(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	name := serverName(instance)
	labels := labelsForComponent(instance, "server")
	selectorLabels := selectorLabelsForComponent(instance, "server")
	replicas := perPodServerReplicas(instance, instance.Spec.Server.ServerReplicas())

	checksum, err := r.serverAuthChecksum(ctx, instance)
	if err != nil {
		return err
	}

	sts := &appsv1.StatefulSet{
		ObjectMeta: metav1.ObjectMeta{
			Name:      name,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, sts, func() error {
		sts.Labels = labels
		var previouslyManaged []string
		sts.Annotations, previouslyManaged = serverWorkloadAnnotations(instance, sts.Annotations)
		podAnnotations := podTemplateAnnotations(sts.Spec.Template.Annotations, checksum, instance.Spec.Server.Annotations, previouslyManaged...)

		// INF-06: with an HPA the live replica count is the HPA's.
		var replicaPtr *int32
		if instance.Spec.Autoscaling == nil || !instance.Spec.Autoscaling.Enabled {
			replicaPtr = &replicas
		} else if sts.Spec.Replicas != nil {
			live := *sts.Spec.Replicas
			replicaPtr = &live
		} else {
			replicaPtr = &replicas
		}

		sts.Spec = appsv1.StatefulSetSpec{
			Replicas: replicaPtr,
			// The pods don't need DNS names (clients reach them through the
			// per-pod Services); the main server Service is the governing one.
			ServiceName:         name,
			PodManagementPolicy: appsv1.ParallelPodManagement,
			Selector: &metav1.LabelSelector{
				MatchLabels: selectorLabels,
			},
			UpdateStrategy: appsv1.StatefulSetUpdateStrategy{
				Type: appsv1.RollingUpdateStatefulSetStrategyType,
			},
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{
					Labels:      labels,
					Annotations: podAnnotations,
				},
				// No matchLabelKeys: a StatefulSet replaces one pod at a
				// time, and the spread over all its pods puts the new one on
				// the node the old one left.
				Spec: serverPodSpec(instance),
			},
		}
		return nil
	})
}

// serverPodSpec is the server pod, shared by the Deployment and the
// StatefulSet. spreadMatchLabelKeys go to the topology spread constraint.
func serverPodSpec(instance *gammav1alpha1.GammaInstance, spreadMatchLabelKeys ...string) corev1.PodSpec {
	port := instance.Spec.Server.ServerPort()
	selectorLabels := selectorLabelsForComponent(instance, "server")
	return corev1.PodSpec{
		// D20/INF-10: the grace period covers the preStop pause, the server's
		// own drain (GAMMA_DRAIN_MAX_SECONDS) and its bounded (10s) shutdown.
		TerminationGracePeriodSeconds: int64Ptr(serverTerminationGraceSeconds),
		SecurityContext:               restrictedPodSecurityContext(nil),
		Containers: []corev1.Container{
			{
				Name:  "server",
				Image: instance.Spec.Server.Image,
				Ports: []corev1.ContainerPort{
					{
						Name:          "ws",
						ContainerPort: port,
						Protocol:      corev1.ProtocolTCP,
					},
				},
				Env: buildServerEnv(instance),
				// D9: Guaranteed-QoS defaults (250m/512Mi) unless
				// the spec overrides resources.
				Resources: guaranteedResources(instance.Spec.Server.Resources, "250m", "512Mi"),
				// D8: restricted Pod Security. The server image runs
				// as the non-root `node` user (uid 1000).
				SecurityContext: restrictedContainerSecurityContext(int64Ptr(1000)),
				ReadinessProbe: &corev1.Probe{
					ProbeHandler: corev1.ProbeHandler{
						HTTPGet: &corev1.HTTPGetAction{
							Path: "/health",
							Port: intstr.FromInt32(port),
						},
					},
					InitialDelaySeconds: 5,
					PeriodSeconds:       10,
				},
				LivenessProbe: &corev1.Probe{
					ProbeHandler: corev1.ProbeHandler{
						HTTPGet: &corev1.HTTPGetAction{
							Path: "/health",
							Port: intstr.FromInt32(port),
						},
					},
					InitialDelaySeconds: 15,
					PeriodSeconds:       20,
				},
				Lifecycle: &corev1.Lifecycle{
					PreStop: &corev1.LifecycleHandler{
						Exec: &corev1.ExecAction{
							// INF-10: see serverDrainCommand.
							Command: serverDrainCommand(),
						},
					},
				},
			},
		},
		// Server pods spread over nodes (maxSkew 1, enforced), so one node
		// going down never takes every pod. This replaces the old preferred
		// pod anti-affinity, which the spread makes redundant; unlike
		// required anti-affinity it still runs more pods than nodes.
		TopologySpreadConstraints: hostnameSpread(selectorLabels, spreadMatchLabelKeys...),
	}
}

// buildServerEnv constructs the environment variable list for the server container.
func buildServerEnv(instance *gammav1alpha1.GammaInstance) []corev1.EnvVar {
	var env []corev1.EnvVar

	if instance.Spec.Redis.IsRedisEnabled() {
		// L8: REDIS_URL (which embeds the password) is mounted from the auth
		// Secret via secretKeyRef — the Deployment spec never carries the
		// plaintext password.
		env = append(env,
			corev1.EnvVar{Name: "STATE_BACKEND", Value: "redis"},
			corev1.EnvVar{
				Name: "REDIS_URL",
				ValueFrom: &corev1.EnvVarSource{
					SecretKeyRef: &corev1.SecretKeySelector{
						LocalObjectReference: corev1.LocalObjectReference{
							Name: redisAuthSecretName(instance),
						},
						Key: redisURLKey,
					},
				},
			},
		)
	} else {
		env = append(env,
			corev1.EnvVar{Name: "STATE_BACKEND", Value: "memory"},
		)
	}

	// D44: `COLYSEUS_SEAT_RESERVATION_TIME` was injected with a misleading
	// "safety margin" claim, but the server never reads it (seat reservation
	// time is set in code, not env). Removed to avoid dead configuration.

	// Inject OTEL environment variables when observability is explicitly configured.
	obs := instance.Spec.Observability
	if obs.Enabled != nil {
		if *obs.Enabled {
			env = append(env, corev1.EnvVar{Name: "OTEL_ENABLED", Value: "true"})
			if obs.OTLPEndpoint != "" {
				env = append(env, corev1.EnvVar{Name: "OTEL_EXPORTER_OTLP_ENDPOINT", Value: obs.OTLPEndpoint})
			}
			if obs.ServiceName != "" {
				env = append(env, corev1.EnvVar{Name: "OTEL_SERVICE_NAME", Value: obs.ServiceName})
			}
		} else {
			env = append(env, corev1.EnvVar{Name: "OTEL_ENABLED", Value: "false"})
		}
	}

	// D19: explicit browser-origin allowlist. When empty, no ALLOWED_ORIGINS
	// is injected and the server fails closed to same-origin requests.
	if len(instance.Spec.Server.AllowedOrigins) > 0 {
		env = append(env, corev1.EnvVar{Name: "ALLOWED_ORIGINS", Value: strings.Join(instance.Spec.Server.AllowedOrigins, ",")})
	}

	if instance.Spec.AudioOverlay.UsesObjectStore() {
		// D1: credentials come from a Secret via secretKeyRef (the in-cluster
		// store's user SecretRef or generated auth Secret, or the external
		// store's SecretRef), never the baked-in defaults.
		env = append(env, objectStoreClientEnv(instance, "AUDIO_OVERLAY_OBJECT_STORE_")...)
		env = append(env,
			corev1.EnvVar{Name: "AUDIO_OVERLAY_OBJECT_STORE_BUCKET", Value: instance.Spec.AudioOverlay.ObjectStore.BucketNameValue()},
			corev1.EnvVar{Name: "AUDIO_OVERLAY_OBJECT_STORE_PREFIX", Value: instance.Spec.AudioOverlay.ObjectStore.PrefixValue()},
		)
	}

	// News Broadcast speech: the server calls the cloud speech API itself.
	env = append(env, buildTTSEnv(instance)...)

	// INF-10: on SIGTERM the server drains — rooms move to another server pod
	// at their next lobby/results screen, and it exits once it hosts none or
	// this many seconds have passed.
	env = append(env, corev1.EnvVar{Name: "GAMMA_DRAIN_MAX_SECONDS", Value: strconv.Itoa(serverDrainMaxSeconds)})

	// Per-pod routing: each pod advertises its own public path, which the
	// operator's routing (cloudflared, HTTPRoute or Ingress — or the user's
	// edge, for a custom client.serverUrl) sends to that pod's Service.
	if usesPerPodRouting(instance) {
		env = append(env,
			corev1.EnvVar{
				Name: "POD_NAME",
				ValueFrom: &corev1.EnvVarSource{
					FieldRef: &corev1.ObjectFieldSelector{FieldPath: "metadata.name"},
				},
			},
			corev1.EnvVar{Name: "GAMMA_PUBLIC_ADDRESS", Value: serverPublicBase(instance) + "/p/{ordinal}"},
		)
	}

	env = append(env, serverSettingsEnv(instance)...)
	env = append(env, clientAddressEnv(instance)...)
	env = append(env, turnstileServerEnv(instance)...)

	// Append user-supplied env vars.
	env = append(env, instance.Spec.Server.Env...)

	// Append secret-sourced env vars (e.g. third-party API keys).
	for _, s := range instance.Spec.Server.SecretEnvVars {
		env = append(env, corev1.EnvVar{
			Name: s.Name,
			ValueFrom: &corev1.EnvVarSource{
				SecretKeyRef: &corev1.SecretKeySelector{
					LocalObjectReference: corev1.LocalObjectReference{
						Name: s.SecretName,
					},
					Key: s.SecretKey,
				},
			},
		})
	}

	return env
}

// turnstileServerEnv passes optional Cloudflare Turnstile verification config
// to the server container. The secret key is always mounted via secretKeyRef;
// TURNSTILE_EXPECTED_HOSTNAME defaults to the instance's public host when unset.
func turnstileServerEnv(instance *gammav1alpha1.GammaInstance) []corev1.EnvVar {
	ts := instance.Spec.Turnstile
	if ts == nil || ts.SecretRef.Name == "" {
		return nil
	}
	env := []corev1.EnvVar{
		{
			Name: "TURNSTILE_SECRET_KEY",
			ValueFrom: &corev1.EnvVarSource{
				SecretKeyRef: &corev1.SecretKeySelector{
					LocalObjectReference: corev1.LocalObjectReference{
						Name: ts.SecretRef.Name,
					},
					Key: ts.SecretRef.SecretKeyName(),
				},
			},
		},
	}
	expectedHost := ts.ExpectedHostname
	if expectedHost == "" {
		expectedHost, _ = instance.Spec.Networking.PublicHost()
	}
	if expectedHost != "" {
		env = append(env, corev1.EnvVar{
			Name:  "TURNSTILE_EXPECTED_HOSTNAME",
			Value: expectedHost,
		})
	}
	return env
}

// serverSettingsEnv passes the optional server settings through, each only
// when set.
func serverSettingsEnv(instance *gammav1alpha1.GammaInstance) []corev1.EnvVar {
	var env []corev1.EnvVar
	add := func(name, value string) {
		env = append(env, corev1.EnvVar{Name: name, Value: value})
	}
	spec := instance.Spec.Server
	if spec.MaxRoomsPerPod != nil {
		add("MAX_ROOMS_PER_PROCESS", strconv.Itoa(int(*spec.MaxRoomsPerPod)))
	}
	if limit := spec.RoomCreateLimit; limit != nil {
		if limit.PerAddress != nil {
			add("ROOM_CREATE_PER_ADDRESS_LIMIT", strconv.Itoa(int(*limit.PerAddress)))
		}
		if limit.WindowSeconds != nil {
			add("ROOM_CREATE_WINDOW_SECONDS", strconv.Itoa(int(*limit.WindowSeconds)))
		}
	}
	if update := spec.ClientUpdate; update != nil {
		if update.MinVersion != "" {
			add("MIN_CLIENT_VERSION", update.MinVersion)
		}
		if update.AppStoreURL != "" {
			add("APP_STORE_URL", update.AppStoreURL)
		}
		if update.PlayStoreURL != "" {
			add("PLAY_STORE_URL", update.PlayStoreURL)
		}
	}
	return env
}

// trustedProxyCIDRs are the peers whose client-address header the server
// believes: the private ranges cluster pods (cloudflared, a Gateway's proxy)
// connect from.
const trustedProxyCIDRs = "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7"

// clientAddressEnv tells the server where a request's real client address
// is, from the networking mode: behind cloudflared, the CF-Connecting-IP
// header Cloudflare sets; behind a Gateway, X-Forwarded-For (or
// CF-Connecting-IP when gateway.behindCloudflare). The server trusts the
// header only from TRUSTED_PROXY_CIDRS peers. Either variable set in
// spec.server.env or secretEnvVars replaces the operator's value. Other
// modes get neither (the server then uses the socket address).
func clientAddressEnv(instance *gammav1alpha1.GammaInstance) []corev1.EnvVar {
	var header string
	switch instance.Spec.Networking.EffectiveMode() {
	case gammav1alpha1.NetworkingModeTunnel:
		header = "cf-connecting-ip"
	case gammav1alpha1.NetworkingModeGateway:
		header = "x-forwarded-for"
		if gw := instance.Spec.Networking.Gateway; gw != nil && gw.BehindCloudflare {
			header = "cf-connecting-ip"
		}
	default:
		return nil
	}
	var env []corev1.EnvVar
	if !userSetsServerEnv(instance, "CLIENT_IP_HEADER") {
		env = append(env, corev1.EnvVar{Name: "CLIENT_IP_HEADER", Value: header})
	}
	if !userSetsServerEnv(instance, "TRUSTED_PROXY_CIDRS") {
		env = append(env, corev1.EnvVar{Name: "TRUSTED_PROXY_CIDRS", Value: trustedProxyCIDRs})
	}
	return env
}

// userSetsServerEnv reports whether spec.server.env or secretEnvVars sets name.
func userSetsServerEnv(instance *gammav1alpha1.GammaInstance, name string) bool {
	for _, e := range instance.Spec.Server.Env {
		if e.Name == name {
			return true
		}
	}
	for _, e := range instance.Spec.Server.SecretEnvVars {
		if e.Name == name {
			return true
		}
	}
	return false
}

// serverServiceAffinity is the shared server Service's session affinity.
// Behind cloudflared or a Gateway every connection comes from one of a few
// proxy pods, so ClientIP affinity would pin each proxy pod to one server pod
// instead of balancing. Nothing on the shared paths needs affinity anyway:
// with per-pod routing, matchmaking, room lookups and Audio Overlay clips work
// on any pod (Redis, object store), and WebSockets and speech clips use the
// hosting pod's own path (docs/deployment-architecture.md, "Affinity"). The
// ingress and none modes keep the historical ClientIP affinity.
func serverServiceAffinity(instance *gammav1alpha1.GammaInstance) (corev1.ServiceAffinity, *corev1.SessionAffinityConfig) {
	switch instance.Spec.Networking.EffectiveMode() {
	case gammav1alpha1.NetworkingModeTunnel, gammav1alpha1.NetworkingModeGateway:
		return corev1.ServiceAffinityNone, nil
	}
	timeoutSeconds := int32(3600)
	return corev1.ServiceAffinityClientIP, &corev1.SessionAffinityConfig{
		ClientIP: &corev1.ClientIPConfig{TimeoutSeconds: &timeoutSeconds},
	}
}

// reconcileServerService ensures the server Service exists (session affinity
// per serverServiceAffinity).
func (r *GammaInstanceReconciler) reconcileServerService(ctx context.Context, instance *gammav1alpha1.GammaInstance) error {
	serverName := serverName(instance)
	port := instance.Spec.Server.ServerPort()
	affinity, affinityConfig := serverServiceAffinity(instance)

	svc := &corev1.Service{
		ObjectMeta: metav1.ObjectMeta{
			Name:      serverName,
			Namespace: instance.Namespace,
		},
	}

	return r.createOrUpdate(ctx, instance, svc, func() error {
		svc.Labels = labelsForComponent(instance, "server")
		applyServiceSpec(svc, corev1.ServiceSpec{
			Type:                  corev1.ServiceTypeClusterIP,
			SessionAffinity:       affinity,
			SessionAffinityConfig: affinityConfig,
			Ports: []corev1.ServicePort{
				{
					Name:       "ws",
					Port:       port,
					TargetPort: intstr.FromInt32(port),
					Protocol:   corev1.ProtocolTCP,
				},
			},
			Selector: selectorLabelsForComponent(instance, "server"),
		})
		return nil
	})
}

// serverPodServiceLabel marks the per-pod Services and carries the ordinal.
const serverPodServiceLabel = "gamma.io/server-ordinal"

// serverPodServiceName is the Service (and Ingress path target) for one
// StatefulSet pod.
func serverPodServiceName(instance *gammav1alpha1.GammaInstance, ordinal int32) string {
	return fmt.Sprintf("%s-server-%d", instance.Name, ordinal)
}

// reconcileServerPodServices keeps one Service per server pod ordinal in
// per-pod routing mode and removes the rest. publishNotReadyAddresses keeps a
// terminating pod reachable: while it drains, its players must still be able
// to reconnect to the games it is finishing.
func (r *GammaInstanceReconciler) reconcileServerPodServices(ctx context.Context, instance *gammav1alpha1.GammaInstance, count int32) error {
	port := instance.Spec.Server.ServerPort()
	for i := int32(0); i < count; i++ {
		ordinal := i
		svc := &corev1.Service{
			ObjectMeta: metav1.ObjectMeta{
				Name:      serverPodServiceName(instance, ordinal),
				Namespace: instance.Namespace,
			},
		}
		if err := r.createOrUpdate(ctx, instance, svc, func() error {
			labels := labelsForComponent(instance, "server")
			labels[serverPodServiceLabel] = strconv.Itoa(int(ordinal))
			svc.Labels = labels
			selector := selectorLabelsForComponent(instance, "server")
			selector["statefulset.kubernetes.io/pod-name"] = serverPodServiceName(instance, ordinal)
			applyServiceSpec(svc, corev1.ServiceSpec{
				Type:                     corev1.ServiceTypeClusterIP,
				PublishNotReadyAddresses: true,
				Ports: []corev1.ServicePort{
					{
						Name:       "ws",
						Port:       port,
						TargetPort: intstr.FromInt32(port),
						Protocol:   corev1.ProtocolTCP,
					},
				},
				Selector: selector,
			})
			return nil
		}); err != nil {
			return err
		}
	}

	existing := &corev1.ServiceList{}
	if err := r.List(ctx, existing,
		client.InNamespace(instance.Namespace),
		client.MatchingLabels{"gamma.io/instance": instance.Name},
		client.HasLabels{serverPodServiceLabel},
	); err != nil {
		return err
	}
	for i := range existing.Items {
		svc := &existing.Items[i]
		ordinal, err := strconv.Atoi(svc.Labels[serverPodServiceLabel])
		if err == nil && int32(ordinal) < count {
			continue
		}
		if !metav1.IsControlledBy(svc, instance) {
			continue
		}
		if err := r.deleteResource(ctx, svc); err != nil {
			return err
		}
	}
	return nil
}

// serverPodRouteCount is how many per-pod Services and Ingress paths to keep:
// one per possible pod in per-pod routing mode. After switching back to a
// single Deployment pod, the routes stay until the StatefulSet is gone, so
// its draining pods can finish their games.
func (r *GammaInstanceReconciler) serverPodRouteCount(ctx context.Context, instance *gammav1alpha1.GammaInstance) (int32, error) {
	if usesPerPodRouting(instance) {
		return serverMaxReplicas(instance), nil
	}
	sts := &appsv1.StatefulSet{}
	err := r.Get(ctx, types.NamespacedName{Name: serverName(instance), Namespace: instance.Namespace}, sts)
	if errors.IsNotFound(err) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	if !metav1.IsControlledBy(sts, instance) {
		return 0, nil
	}
	if sts.Spec.Replicas != nil {
		return *sts.Spec.Replicas, nil
	}
	return 1, nil
}

func int64Ptr(i int64) *int64 {
	return &i
}

// serverDrainMaxSeconds bounds the server's drain (INF-10): how long a
// terminating pod waits for its games to reach a point where they can move to
// another pod. Below the cluster autoscaler's default 600s graceful-termination
// cap, so a scale-down drain is never cut short.
const serverDrainMaxSeconds = 540

// serverPreStopSeconds is the preStop pause before SIGTERM (see serverDrainCommand).
const serverPreStopSeconds = 5

// serverTerminationGraceSeconds covers the preStop pause, the drain and the
// server's bounded (10s) shutdown, with margin.
const serverTerminationGraceSeconds = serverPreStopSeconds + serverDrainMaxSeconds + 30

// serverDrainCommand returns the server container's preStop hook (INF-10).
//
// The drain itself happens in the server: on SIGTERM it stops taking new
// rooms, moves each room to another server pod as soon as it reaches the lobby
// or its results screen (players follow automatically, keeping the room code,
// names and scores), and exits once it hosts no rooms or after
// GAMMA_DRAIN_MAX_SECONDS. With no other server pod to move to, rooms finish
// where they are until that limit.
//
// The hook only pauses briefly so that, by the time the drain starts, the
// terminating pod has left the main Service's endpoints everywhere: players
// following a moved room must not be routed back to it. (Per-pod Services
// publish not-ready addresses, so a draining pod stays reachable for the games
// it is finishing.)
func serverDrainCommand() []string {
	return []string{"sh", "-c", fmt.Sprintf("sleep %d", serverPreStopSeconds)}
}

// hasColyseusProxy returns true when the GammaInstance spec indicates a
// @colyseus/proxy layer is deployed, which enables room-aware routing
// across multiple server pods.
func hasColyseusProxy(instance *gammav1alpha1.GammaInstance) bool {
	if instance.Spec.Server.Annotations == nil {
		return false
	}
	_, ok := instance.Spec.Server.Annotations["gamma.io/colyseus-proxy"]
	return ok
}

// serverPublicBase is the browser-facing server address without its scheme
// (e.g. "gamma.example.com/ws"), taken from the client's server URL — the
// explicit client.serverUrl or the one derived from the networking mode's
// public host. Empty when there is none.
func serverPublicBase(instance *gammav1alpha1.GammaInstance) string {
	raw := runtimeClientServerURL(instance)
	if raw == "" {
		return ""
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return ""
	}
	return u.Host + strings.TrimRight(u.Path, "/")
}

// perPodRoutingAvailable reports whether the server can run several pods
// without a proxy: rooms are found through Redis, and each pod needs a public
// path of its own under the server URL.
func perPodRoutingAvailable(instance *gammav1alpha1.GammaInstance) bool {
	return instance.Spec.Redis.IsRedisEnabled() && serverPublicBase(instance) != ""
}

// serverMaxReplicas is the most server pods the spec can run: the HPA's
// maximum when autoscaling is on, else spec.server.replicas.
func serverMaxReplicas(instance *gammav1alpha1.GammaInstance) int32 {
	n := instance.Spec.Server.ServerReplicas()
	if as := instance.Spec.Autoscaling; as != nil && as.Enabled {
		n = as.MaxReplicas
		if n <= 0 {
			n = 5
		}
		if as.MinReplicas > n {
			n = as.MinReplicas
		}
	}
	return n
}

// usesPerPodRouting reports whether the server runs as a StatefulSet with a
// public path per pod: more than one pod is wanted, there is no proxy, and
// per-pod routing is available.
func usesPerPodRouting(instance *gammav1alpha1.GammaInstance) bool {
	return !hasColyseusProxy(instance) && serverMaxReplicas(instance) > 1 && perPodRoutingAvailable(instance)
}

// perPodServerReplicas raises a per-pod replica count to at least 2: with a
// single pod there is nowhere to move rooms to during a rollout, and a
// StatefulSet replaces a pod only after the old one has gone.
func perPodServerReplicas(instance *gammav1alpha1.GammaInstance, desired int32) int32 {
	if usesPerPodRouting(instance) && desired < 2 {
		return 2
	}
	return desired
}

// capServerReplicas enforces the single-replica ceiling for the game server
// (D15): Colyseus rooms live in pod-local memory, so more than one pod needs
// either a @colyseus/proxy routing layer or per-pod routing (Redis plus a
// public server URL). Without either the server runs 1 replica regardless of
// the requested count. All replica-count decisions (Reconcile validation, the
// server workload, and the HPA bounds) go through this one helper so the rule
// cannot drift between call sites.
func capServerReplicas(instance *gammav1alpha1.GammaInstance, desired int32) int32 {
	if desired > 1 && !hasColyseusProxy(instance) && !perPodRoutingAvailable(instance) {
		return 1
	}
	return desired
}
