package controller

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"regexp"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	policyv1 "k8s.io/api/policy/v1"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/types"
	crclient "sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/client/fake"
	"sigs.k8s.io/controller-runtime/pkg/client/interceptor"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"
	"sigs.k8s.io/yaml"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

const testTunnelID = "6ff42ae2-765d-4adf-8112-31c55c1551ef"

// tunnelInstance is two server pods behind a Cloudflare Tunnel. The mode is
// left unset: networking.host selects the tunnel by default.
func tunnelInstance() *gammav1alpha1.GammaInstance {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Server.Replicas = int32Ptr(2)
	instance.Spec.Client.ServerURL = ""
	instance.Spec.Networking = gammav1alpha1.NetworkingSpec{
		Host: "gamma.example.com",
		Tunnel: &gammav1alpha1.TunnelSpec{
			TunnelID:             testTunnelID,
			CredentialsSecretRef: gammav1alpha1.TunnelCredentialsSecretRef{Name: "gamma-tunnel"},
		},
	}
	return instance
}

// gatewayInstance is two server pods behind the user's Gateway.
func gatewayInstance() *gammav1alpha1.GammaInstance {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Server.Replicas = int32Ptr(2)
	instance.Spec.Client.ServerURL = ""
	instance.Spec.Networking = gammav1alpha1.NetworkingSpec{
		Mode: gammav1alpha1.NetworkingModeGateway,
		Host: "gamma.example.com",
		Gateway: &gammav1alpha1.GatewaySpec{
			ParentRef: gammav1alpha1.GatewayParentRef{Name: "public", Namespace: "gateway-system", SectionName: "https"},
		},
	}
	return instance
}

type cloudflaredFile struct {
	Tunnel          string `json:"tunnel"`
	CredentialsFile string `json:"credentials-file"`
	Ingress         []struct {
		Hostname string `json:"hostname"`
		Path     string `json:"path"`
		Service  string `json:"service"`
	} `json:"ingress"`
}

func loadCloudflaredConfig(t *testing.T, c crclient.Client) (cloudflaredFile, string) {
	t.Helper()
	cm := &corev1.ConfigMap{}
	getObj(t, c, "my-gamma-cloudflared", cm)
	raw := cm.Data["config.yaml"]
	var cfg cloudflaredFile
	require.NoError(t, yaml.Unmarshal([]byte(raw), &cfg), raw)
	return cfg, raw
}

// cloudflaredRoute evaluates the rules the way cloudflared does: in order,
// first match wins, `path` is a Go regular expression on the request path.
func cloudflaredRoute(t *testing.T, cfg cloudflaredFile, host, path string) string {
	t.Helper()
	for _, rule := range cfg.Ingress {
		if rule.Hostname != "" && rule.Hostname != host {
			continue
		}
		if rule.Path != "" && !regexp.MustCompile(rule.Path).MatchString(path) {
			continue
		}
		return rule.Service
	}
	t.Fatalf("no rule matched %s%s (cloudflared requires a catch-all)", host, path)
	return ""
}

func getHTTPRoute(t *testing.T, c crclient.Client, name string) *unstructured.Unstructured {
	t.Helper()
	route := newHTTPRoute(name, "default")
	getObj(t, c, name, route)
	return route
}

func httpRouteExists(t *testing.T, c crclient.Client, name string) bool {
	t.Helper()
	return exists(t, c, name, newHTTPRoute(name, "default"))
}

func networkingCondition(t *testing.T, c crclient.Client) *metav1.Condition {
	t.Helper()
	fresh := &gammav1alpha1.GammaInstance{}
	getObj(t, c, "my-gamma", fresh)
	return meta.FindStatusCondition(fresh.Status.Conditions, networkingReadyCondition)
}

func isHTTPRouteObject(obj runtime.Object) bool {
	return obj.GetObjectKind().GroupVersionKind().Group == gatewayAPIGroup
}

// noGatewayAPICalls fails the test on any HTTPRoute request: outside the
// gateway mode the operator must not touch them (clusters and envtest
// without the Gateway API).
func noGatewayAPICalls(t *testing.T) interceptor.Funcs {
	return interceptor.Funcs{
		Get: func(ctx context.Context, c crclient.WithWatch, key crclient.ObjectKey, obj crclient.Object, opts ...crclient.GetOption) error {
			if isHTTPRouteObject(obj) {
				t.Errorf("unexpected HTTPRoute get %s", key)
			}
			return c.Get(ctx, key, obj, opts...)
		},
		List: func(ctx context.Context, c crclient.WithWatch, list crclient.ObjectList, opts ...crclient.ListOption) error {
			if isHTTPRouteObject(list) {
				t.Errorf("unexpected HTTPRoute list")
			}
			return c.List(ctx, list, opts...)
		},
		Create: func(ctx context.Context, c crclient.WithWatch, obj crclient.Object, opts ...crclient.CreateOption) error {
			if isHTTPRouteObject(obj) {
				t.Errorf("unexpected HTTPRoute create %s", obj.GetName())
			}
			return c.Create(ctx, obj, opts...)
		},
	}
}

func newFakeReconcilerWith(funcs interceptor.Funcs, objs ...crclient.Object) (*GammaInstanceReconciler, crclient.Client) {
	s := newScheme()
	builder := fake.NewClientBuilder().WithScheme(s).WithObjects(objs...).WithInterceptorFuncs(funcs)
	for _, o := range objs {
		if gi, ok := o.(*gammav1alpha1.GammaInstance); ok {
			builder = builder.WithStatusSubresource(gi)
		}
	}
	c := builder.Build()
	return &GammaInstanceReconciler{Client: c, Scheme: s}, c
}

func updateInstance(t *testing.T, c crclient.Client, mutate func(*gammav1alpha1.GammaInstance)) {
	t.Helper()
	fresh := &gammav1alpha1.GammaInstance{}
	getObj(t, c, "my-gamma", fresh)
	mutate(fresh)
	require.NoError(t, c.Update(context.Background(), fresh))
}

func TestNetworkingEffectiveModeAndPublicHost(t *testing.T) {
	tunnel := &gammav1alpha1.TunnelSpec{TunnelID: testTunnelID}
	cases := []struct {
		name string
		spec gammav1alpha1.NetworkingSpec
		mode string
		host string
		tls  bool
	}{
		{name: "nothing set", spec: gammav1alpha1.NetworkingSpec{}, mode: "none"},
		{name: "host defaults to tunnel", spec: gammav1alpha1.NetworkingSpec{Host: "a.example.com", Tunnel: tunnel}, mode: "tunnel", host: "a.example.com", tls: true},
		{name: "tunnel without host", spec: gammav1alpha1.NetworkingSpec{Tunnel: tunnel}, mode: "tunnel"},
		{name: "legacy ingress manifest", spec: gammav1alpha1.NetworkingSpec{Ingress: gammav1alpha1.IngressSpec{Enabled: true, Host: "old.example.com"}}, mode: "ingress", host: "old.example.com"},
		{name: "legacy ingress with tls", spec: gammav1alpha1.NetworkingSpec{Ingress: gammav1alpha1.IngressSpec{Enabled: true, Host: "old.example.com", TLS: gammav1alpha1.IngressTLSSpec{Enabled: true}}}, mode: "ingress", host: "old.example.com", tls: true},
		{name: "ingress beats host when unset mode", spec: gammav1alpha1.NetworkingSpec{Host: "new.example.com", Ingress: gammav1alpha1.IngressSpec{Enabled: true}}, mode: "ingress", host: "new.example.com"},
		{name: "explicit ingress mode", spec: gammav1alpha1.NetworkingSpec{Mode: "ingress", Host: "a.example.com"}, mode: "ingress", host: "a.example.com"},
		{name: "gateway tls defaults on", spec: gammav1alpha1.NetworkingSpec{Mode: "gateway", Host: "a.example.com", Gateway: &gammav1alpha1.GatewaySpec{}}, mode: "gateway", host: "a.example.com", tls: true},
		{name: "gateway tls off", spec: gammav1alpha1.NetworkingSpec{Mode: "gateway", Host: "a.example.com", Gateway: &gammav1alpha1.GatewaySpec{TLS: boolPtr(false)}}, mode: "gateway", host: "a.example.com"},
		{name: "none ignores host", spec: gammav1alpha1.NetworkingSpec{Mode: "none", Host: "a.example.com"}, mode: "none"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.mode, tc.spec.EffectiveMode())
			host, tls := tc.spec.PublicHost()
			assert.Equal(t, tc.host, host)
			assert.Equal(t, tc.tls, tls)
		})
	}
}

// The client's server URL and the server pods' public addresses follow the
// networking mode through one helper.
func TestRuntimeClientServerURL_FollowsNetworkingMode(t *testing.T) {
	tunnel := tunnelInstance()
	assert.Equal(t, "wss://gamma.example.com/ws", runtimeClientServerURL(tunnel), "Cloudflare always terminates TLS")
	assert.Equal(t, "gamma.example.com/ws", serverPublicBase(tunnel))

	gateway := gatewayInstance()
	assert.Equal(t, "wss://gamma.example.com/ws", runtimeClientServerURL(gateway))
	gateway.Spec.Networking.Gateway.TLS = boolPtr(false)
	assert.Equal(t, "ws://gamma.example.com/ws", runtimeClientServerURL(gateway))

	legacy := newTestInstance("my-gamma", "default")
	legacy.Spec.Client.ServerURL = ""
	legacy.Spec.Networking.Ingress = gammav1alpha1.IngressSpec{Enabled: true, Host: "old.example.com"}
	assert.Equal(t, "ws://old.example.com/ws", runtimeClientServerURL(legacy))
	legacy.Spec.Networking.Ingress.TLS.Enabled = true
	assert.Equal(t, "wss://old.example.com/ws", runtimeClientServerURL(legacy))

	none := newTestInstance("my-gamma", "default")
	none.Spec.Client.ServerURL = ""
	none.Spec.Networking = gammav1alpha1.NetworkingSpec{Mode: "none", Host: "gamma.example.com"}
	assert.Equal(t, "", runtimeClientServerURL(none))

	explicit := tunnelInstance()
	explicit.Spec.Client.ServerURL = "wss://edge.example.com/game"
	assert.Equal(t, "wss://edge.example.com/game", runtimeClientServerURL(explicit), "client.serverUrl wins")
}

func TestReconcile_TunnelMode(t *testing.T) {
	r, c := newFakeReconcilerWith(noGatewayAPICalls(t), tunnelInstance())
	reconcileOnce(t, r, "my-gamma")

	// Generated cloudflared config: per-pod rules, shared server paths, the
	// client, then the catch-all.
	cfg, raw := loadCloudflaredConfig(t, c)
	assert.Equal(t, testTunnelID, cfg.Tunnel)
	assert.Equal(t, "/etc/cloudflared/creds/credentials.json", cfg.CredentialsFile)
	require.Len(t, cfg.Ingress, 7, raw)
	assert.Equal(t, "^/ws/p/0(/|$)", cfg.Ingress[0].Path)
	assert.Equal(t, "http://my-gamma-server-0.default.svc:2567", cfg.Ingress[0].Service)
	assert.Equal(t, "^/ws/p/1(/|$)", cfg.Ingress[1].Path)
	assert.Equal(t, "http://my-gamma-server-1.default.svc:2567", cfg.Ingress[1].Service)
	assert.Equal(t, "^/api/audio-overlay(/|$)", cfg.Ingress[2].Path)
	assert.Equal(t, "^/api/tts(/|$)", cfg.Ingress[3].Path)
	assert.Equal(t, "^/ws(/|$)", cfg.Ingress[4].Path)
	assert.Equal(t, "http://my-gamma-client.default.svc:80", cfg.Ingress[5].Service)
	assert.Empty(t, cfg.Ingress[5].Path)
	assert.Equal(t, "http_status:404", cfg.Ingress[6].Service)
	assert.Empty(t, cfg.Ingress[6].Hostname, "the last rule must be a catch-all")
	for _, rule := range cfg.Ingress[:6] {
		assert.Equal(t, "gamma.example.com", rule.Hostname)
	}

	server := "http://my-gamma-server.default.svc:2567"
	for path, want := range map[string]string{
		"/ws/p/0/AbCdEf/xyz?sessionId=1":        "http://my-gamma-server-0.default.svc:2567",
		"/ws/p/0":                               "http://my-gamma-server-0.default.svc:2567",
		"/ws/p/1/api/tts/audio/clip":            "http://my-gamma-server-1.default.svc:2567",
		"/ws/p/10/x":                            server, // no pod 10: falls through to /ws
		"/ws/matchmake/joinOrCreate/gamma_room": server,
		"/ws/api/rooms/ABCD":                    server,
		"/api/tts/audio/clip":                   server,
		"/api/audio-overlay/clips/c1":           server,
		"/":                                     "http://my-gamma-client.default.svc:80",
		"/assets/index.js":                      "http://my-gamma-client.default.svc:80",
		"/wsx":                                  "http://my-gamma-client.default.svc:80",
	} {
		assert.Equal(t, want, cloudflaredRoute(t, cfg, "gamma.example.com", path), path)
	}
	assert.Equal(t, "http_status:404", cloudflaredRoute(t, cfg, "other.example.com", "/ws"))

	// cloudflared Deployment.
	deploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-cloudflared", deploy)
	require.NotNil(t, deploy.Spec.Replicas)
	assert.Equal(t, int32(2), *deploy.Spec.Replicas)
	pod := deploy.Spec.Template.Spec
	require.Len(t, pod.Containers, 1)
	container := pod.Containers[0]
	assert.Equal(t, gammav1alpha1.DefaultCloudflaredImage, container.Image)
	assert.Equal(t, []string{"cloudflared", "tunnel", "--no-autoupdate", "--config", "/etc/cloudflared/config/config.yaml",
		"--metrics", "0.0.0.0:2000", "--grace-period", "30s", "run"}, container.Command)
	require.NotNil(t, container.ReadinessProbe)
	assert.Equal(t, "/ready", container.ReadinessProbe.HTTPGet.Path)
	assert.Equal(t, int32(2000), container.ReadinessProbe.HTTPGet.Port.IntVal)
	require.NotNil(t, container.LivenessProbe)
	assert.Equal(t, "/ready", container.LivenessProbe.HTTPGet.Path)
	assert.Equal(t, "100m", container.Resources.Requests.Cpu().String(), "small Guaranteed defaults")
	assert.Equal(t, "128Mi", container.Resources.Requests.Memory().String())
	require.NotNil(t, container.SecurityContext.RunAsUser)
	assert.Equal(t, int64(65532), *container.SecurityContext.RunAsUser)
	assert.False(t, *pod.AutomountServiceAccountToken)

	volumes := map[string]corev1.Volume{}
	for _, v := range pod.Volumes {
		volumes[v.Name] = v
	}
	require.NotNil(t, volumes["credentials"].Secret)
	assert.Equal(t, "gamma-tunnel", volumes["credentials"].Secret.SecretName)
	assert.Equal(t, []corev1.KeyToPath{{Key: "credentials.json", Path: "credentials.json"}}, volumes["credentials"].Secret.Items)
	require.NotNil(t, volumes["config"].ConfigMap)
	assert.Equal(t, "my-gamma-cloudflared", volumes["config"].ConfigMap.Name)

	spread := pod.TopologySpreadConstraints
	require.Len(t, spread, 1)
	assert.Equal(t, int32(1), spread[0].MaxSkew)
	assert.Equal(t, "kubernetes.io/hostname", spread[0].TopologyKey)
	assert.Equal(t, corev1.DoNotSchedule, spread[0].WhenUnsatisfiable)
	assert.Equal(t, "cloudflared", spread[0].LabelSelector.MatchLabels["app.kubernetes.io/component"])
	assert.Equal(t, []string{"pod-template-hash"}, spread[0].MatchLabelKeys)
	require.NotNil(t, spread[0].NodeTaintsPolicy)
	assert.Equal(t, corev1.NodeInclusionPolicyHonor, *spread[0].NodeTaintsPolicy)

	sum := sha256.Sum256([]byte(raw))
	assert.Equal(t, hex.EncodeToString(sum[:]), deploy.Spec.Template.Annotations[configHashAnnotation])

	pdb := &policyv1.PodDisruptionBudget{}
	getObj(t, c, "my-gamma-cloudflared", pdb)
	assert.Equal(t, 1, pdb.Spec.MaxUnavailable.IntValue())

	// Server: per-pod addresses on the tunnel host, client address from
	// CF-Connecting-IP, no ClientIP affinity behind the proxy.
	sts := &appsv1.StatefulSet{}
	getObj(t, c, "my-gamma-server", sts)
	env := envByName(sts.Spec.Template.Spec.Containers[0].Env)
	assert.Equal(t, "gamma.example.com/ws/p/{ordinal}", env["GAMMA_PUBLIC_ADDRESS"].Value)
	assert.Equal(t, "cf-connecting-ip", env["CLIENT_IP_HEADER"].Value)
	assert.Equal(t, "10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7", env["TRUSTED_PROXY_CIDRS"].Value)

	svc := &corev1.Service{}
	getObj(t, c, "my-gamma-server", svc)
	assert.Equal(t, corev1.ServiceAffinityNone, svc.Spec.SessionAffinity)
	assert.Nil(t, svc.Spec.SessionAffinityConfig)

	clientDeploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-client", clientDeploy)
	assert.Equal(t, "wss://gamma.example.com/ws", envByName(clientDeploy.Spec.Template.Spec.Containers[0].Env)["GAMMA_SERVER_URL"].Value)

	assert.False(t, exists(t, c, "my-gamma", &networkingv1.Ingress{}))

	// Status: no cloudflared replica connected yet → not Running.
	fresh := &gammav1alpha1.GammaInstance{}
	getObj(t, c, "my-gamma", fresh)
	assert.Equal(t, "tunnel", fresh.Status.NetworkingMode)
	cond := meta.FindStatusCondition(fresh.Status.Conditions, networkingReadyCondition)
	require.NotNil(t, cond)
	assert.Equal(t, metav1.ConditionFalse, cond.Status)
	assert.Equal(t, "TunnelNotConnected", cond.Reason)
	assert.Contains(t, cond.Message, "gamma-tunnel")

	deploy.Status.ReadyReplicas = 2
	require.NoError(t, c.Status().Update(context.Background(), deploy))
	reconcileOnce(t, r, "my-gamma")
	cond = networkingCondition(t, c)
	require.NotNil(t, cond)
	assert.Equal(t, metav1.ConditionTrue, cond.Status)
	assert.Equal(t, "TunnelConnected", cond.Reason)
}

func TestReconcile_TunnelRulesFollowServerReplicas(t *testing.T) {
	instance := tunnelInstance()
	instance.Spec.Server.Replicas = int32Ptr(3)
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	cfg, _ := loadCloudflaredConfig(t, c)
	require.Len(t, cfg.Ingress, 8)
	assert.Equal(t, "http://my-gamma-server-2.default.svc:2567", cloudflaredRoute(t, cfg, "gamma.example.com", "/ws/p/2/x"))
	deploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-cloudflared", deploy)
	before := deploy.Spec.Template.Annotations[configHashAnnotation]

	updateInstance(t, c, func(gi *gammav1alpha1.GammaInstance) { gi.Spec.Server.Replicas = int32Ptr(2) })
	reconcileOnce(t, r, "my-gamma")
	cfg, _ = loadCloudflaredConfig(t, c)
	require.Len(t, cfg.Ingress, 7, "the removed pod's rule goes")
	assert.Equal(t, "http://my-gamma-server.default.svc:2567", cloudflaredRoute(t, cfg, "gamma.example.com", "/ws/p/2/x"))
	getObj(t, c, "my-gamma-cloudflared", deploy)
	assert.NotEqual(t, before, deploy.Spec.Template.Annotations[configHashAnnotation], "a new config rolls cloudflared")

	// With an HPA there is a rule for every pod it may add.
	updateInstance(t, c, func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Autoscaling = &gammav1alpha1.AutoscalingSpec{Enabled: true, MinReplicas: 2, MaxReplicas: 4}
	})
	reconcileOnce(t, r, "my-gamma")
	cfg, _ = loadCloudflaredConfig(t, c)
	assert.Len(t, cfg.Ingress, 4+5)

	// One server pod: no per-pod rules (once the StatefulSet is gone).
	updateInstance(t, c, func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Autoscaling = nil
		gi.Spec.Server.Replicas = int32Ptr(1)
	})
	reconcileOnce(t, r, "my-gamma")
	server := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-server", server)
	server.Status.ReadyReplicas = 1
	require.NoError(t, c.Status().Update(context.Background(), server))
	reconcileOnce(t, r, "my-gamma")
	reconcileOnce(t, r, "my-gamma")
	cfg, _ = loadCloudflaredConfig(t, c)
	require.Len(t, cfg.Ingress, 5)
	assert.Equal(t, "http://my-gamma-server.default.svc:2567", cloudflaredRoute(t, cfg, "gamma.example.com", "/ws/p/0/x"))
	env := envByName(server.Spec.Template.Spec.Containers[0].Env)
	assert.NotContains(t, env, "GAMMA_PUBLIC_ADDRESS")
}

func TestReconcile_TunnelOverrides(t *testing.T) {
	instance := tunnelInstance()
	instance.Spec.Networking.Mode = gammav1alpha1.NetworkingModeTunnel
	instance.Spec.Networking.Tunnel.Image = "cloudflare/cloudflared:2026.11.2"
	instance.Spec.Networking.Tunnel.Replicas = int32Ptr(3)
	instance.Spec.Networking.Tunnel.CredentialsSecretRef.Key = "tunnel.json"
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	deploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-cloudflared", deploy)
	assert.Equal(t, int32(3), *deploy.Spec.Replicas)
	assert.Equal(t, "cloudflare/cloudflared:2026.11.2", deploy.Spec.Template.Spec.Containers[0].Image)
	for _, v := range deploy.Spec.Template.Spec.Volumes {
		if v.Name == "credentials" {
			assert.Equal(t, []corev1.KeyToPath{{Key: "tunnel.json", Path: "credentials.json"}}, v.Secret.Items)
		}
	}
}

func TestReconcile_GatewayMode(t *testing.T) {
	r, c := newFakeReconciler(gatewayInstance())
	reconcileOnce(t, r, "my-gamma")

	main := getHTTPRoute(t, c, "my-gamma")
	assert.Equal(t, "gateway", main.GetLabels()["app.kubernetes.io/component"])
	require.Len(t, main.GetOwnerReferences(), 1, "owned by the instance")
	parents, _, _ := unstructured.NestedSlice(main.Object, "spec", "parentRefs")
	require.Len(t, parents, 1)
	assert.Equal(t, map[string]interface{}{
		"group": "gateway.networking.k8s.io", "kind": "Gateway",
		"name": "public", "namespace": "gateway-system", "sectionName": "https",
	}, parents[0])
	hostnames, _, _ := unstructured.NestedStringSlice(main.Object, "spec", "hostnames")
	assert.Equal(t, []string{"gamma.example.com"}, hostnames)

	rules, _, _ := unstructured.NestedSlice(main.Object, "spec", "rules")
	require.Len(t, rules, 2)
	serverRule := rules[0].(map[string]interface{})
	var paths []string
	for _, m := range serverRule["matches"].([]interface{}) {
		value, _, _ := unstructured.NestedString(m.(map[string]interface{}), "path", "value")
		kind, _, _ := unstructured.NestedString(m.(map[string]interface{}), "path", "type")
		assert.Equal(t, "PathPrefix", kind)
		paths = append(paths, value)
	}
	assert.Equal(t, []string{"/api/audio-overlay", "/api/tts", "/ws"}, paths)
	backend := serverRule["backendRefs"].([]interface{})[0].(map[string]interface{})
	assert.Equal(t, "my-gamma-server", backend["name"])
	assert.EqualValues(t, 2567, backend["port"])
	timeout, _, _ := unstructured.NestedString(serverRule, "timeouts", "request")
	assert.Equal(t, "0s", timeout, "WebSockets must not hit a request timeout")
	clientRule := rules[1].(map[string]interface{})
	clientBackend := clientRule["backendRefs"].([]interface{})[0].(map[string]interface{})
	assert.Equal(t, "my-gamma-client", clientBackend["name"])
	assert.EqualValues(t, 80, clientBackend["port"])

	for i, name := range []string{"my-gamma-server-0", "my-gamma-server-1"} {
		route := getHTTPRoute(t, c, name)
		assert.Equal(t, []string{"0", "1"}[i], route.GetLabels()[serverPodServiceLabel])
		rules, _, _ := unstructured.NestedSlice(route.Object, "spec", "rules")
		require.Len(t, rules, 1)
		rule := rules[0].(map[string]interface{})
		value, _, _ := unstructured.NestedString(rule["matches"].([]interface{})[0].(map[string]interface{}), "path", "value")
		assert.Equal(t, []string{"/ws/p/0", "/ws/p/1"}[i], value, "unstripped per-pod path")
		assert.Equal(t, name, rule["backendRefs"].([]interface{})[0].(map[string]interface{})["name"])
		timeout, _, _ := unstructured.NestedString(rule, "timeouts", "request")
		assert.Equal(t, "0s", timeout)
	}
	assert.False(t, httpRouteExists(t, c, "my-gamma-server-2"))

	// Server and client follow the Gateway's host.
	sts := &appsv1.StatefulSet{}
	getObj(t, c, "my-gamma-server", sts)
	env := envByName(sts.Spec.Template.Spec.Containers[0].Env)
	assert.Equal(t, "gamma.example.com/ws/p/{ordinal}", env["GAMMA_PUBLIC_ADDRESS"].Value)
	assert.Equal(t, "x-forwarded-for", env["CLIENT_IP_HEADER"].Value)
	assert.Equal(t, trustedProxyCIDRs, env["TRUSTED_PROXY_CIDRS"].Value)
	clientDeploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-client", clientDeploy)
	assert.Equal(t, "wss://gamma.example.com/ws", envByName(clientDeploy.Spec.Template.Spec.Containers[0].Env)["GAMMA_SERVER_URL"].Value)
	assert.False(t, exists(t, c, "my-gamma-cloudflared", &appsv1.Deployment{}))
	assert.False(t, exists(t, c, "my-gamma", &networkingv1.Ingress{}))

	// No verdict from the Gateway yet.
	cond := networkingCondition(t, c)
	require.NotNil(t, cond)
	assert.Equal(t, metav1.ConditionUnknown, cond.Status)
	assert.Equal(t, "RoutePending", cond.Reason)

	// The Gateway rejects the route → NetworkingReady False with its reason.
	main = getHTTPRoute(t, c, "my-gamma")
	require.NoError(t, unstructured.SetNestedSlice(main.Object, []interface{}{
		map[string]interface{}{
			"parentRef":      map[string]interface{}{"name": "public", "namespace": "gateway-system"},
			"controllerName": "gateway.envoyproxy.io/gatewayclass-controller",
			"conditions": []interface{}{map[string]interface{}{
				"type": "Accepted", "status": "False", "reason": "NotAllowedByListeners",
				"message": "no listener allows routes from namespace default",
			}},
		},
	}, "status", "parents"))
	require.NoError(t, c.Update(context.Background(), main))
	reconcileOnce(t, r, "my-gamma")
	cond = networkingCondition(t, c)
	require.NotNil(t, cond)
	assert.Equal(t, metav1.ConditionFalse, cond.Status)
	assert.Equal(t, "RouteNotAccepted", cond.Reason)
	assert.Contains(t, cond.Message, "NotAllowedByListeners")

	main = getHTTPRoute(t, c, "my-gamma")
	require.NoError(t, unstructured.SetNestedSlice(main.Object, []interface{}{
		map[string]interface{}{
			"parentRef":  map[string]interface{}{"name": "public", "namespace": "gateway-system"},
			"conditions": []interface{}{map[string]interface{}{"type": "Accepted", "status": "True", "reason": "Accepted"}},
		},
	}, "status", "parents"))
	require.NoError(t, c.Update(context.Background(), main))
	reconcileOnce(t, r, "my-gamma")
	cond = networkingCondition(t, c)
	require.NotNil(t, cond)
	assert.Equal(t, metav1.ConditionTrue, cond.Status)
	assert.Equal(t, "RouteAccepted", cond.Reason)
}

func TestReconcile_GatewayOptions(t *testing.T) {
	instance := gatewayInstance()
	instance.Spec.Networking.Gateway = &gammav1alpha1.GatewaySpec{
		ParentRef:        gammav1alpha1.GatewayParentRef{Name: "public"},
		TLS:              boolPtr(false),
		BehindCloudflare: true,
	}
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")

	main := getHTTPRoute(t, c, "my-gamma")
	parents, _, _ := unstructured.NestedSlice(main.Object, "spec", "parentRefs")
	assert.Equal(t, map[string]interface{}{"group": "gateway.networking.k8s.io", "kind": "Gateway", "name": "public"}, parents[0],
		"no namespace or sectionName unless set")
	sts := &appsv1.StatefulSet{}
	getObj(t, c, "my-gamma-server", sts)
	assert.Equal(t, "cf-connecting-ip", envByName(sts.Spec.Template.Spec.Containers[0].Env)["CLIENT_IP_HEADER"].Value)
	clientDeploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-client", clientDeploy)
	assert.Equal(t, "ws://gamma.example.com/ws", envByName(clientDeploy.Spec.Template.Spec.Containers[0].Env)["GAMMA_SERVER_URL"].Value)
}

func TestReconcile_GatewayPerPodRoutesFollowReplicas(t *testing.T) {
	instance := gatewayInstance()
	instance.Spec.Server.Replicas = int32Ptr(3)
	r, c := newFakeReconciler(instance)
	reconcileOnce(t, r, "my-gamma")
	assert.True(t, httpRouteExists(t, c, "my-gamma-server-2"))

	updateInstance(t, c, func(gi *gammav1alpha1.GammaInstance) { gi.Spec.Server.Replicas = int32Ptr(2) })
	reconcileOnce(t, r, "my-gamma")
	assert.False(t, httpRouteExists(t, c, "my-gamma-server-2"), "the removed pod's route goes")
	assert.True(t, httpRouteExists(t, c, "my-gamma-server-1"))
	assert.True(t, httpRouteExists(t, c, "my-gamma"))
}

// Without the Gateway API CRDs, gateway mode reports a condition instead of
// failing the reconcile, and the rest of the instance still deploys.
func TestReconcile_GatewayAPIMissing(t *testing.T) {
	noMatch := func(obj runtime.Object) error {
		if isHTTPRouteObject(obj) {
			return &meta.NoKindMatchError{GroupKind: httpRouteGVK.GroupKind(), SearchedVersions: []string{"v1"}}
		}
		return nil
	}
	funcs := interceptor.Funcs{
		Get: func(ctx context.Context, c crclient.WithWatch, key crclient.ObjectKey, obj crclient.Object, opts ...crclient.GetOption) error {
			if err := noMatch(obj); err != nil {
				return err
			}
			return c.Get(ctx, key, obj, opts...)
		},
		Create: func(ctx context.Context, c crclient.WithWatch, obj crclient.Object, opts ...crclient.CreateOption) error {
			if err := noMatch(obj); err != nil {
				return err
			}
			return c.Create(ctx, obj, opts...)
		},
		List: func(ctx context.Context, c crclient.WithWatch, list crclient.ObjectList, opts ...crclient.ListOption) error {
			if err := noMatch(list); err != nil {
				return err
			}
			return c.List(ctx, list, opts...)
		},
	}
	r, c := newFakeReconcilerWith(funcs, gatewayInstance())
	reconcileOnce(t, r, "my-gamma")

	assert.True(t, exists(t, c, "my-gamma-server", &appsv1.StatefulSet{}))
	assert.True(t, exists(t, c, "my-gamma-client", &appsv1.Deployment{}))
	fresh := &gammav1alpha1.GammaInstance{}
	getObj(t, c, "my-gamma", fresh)
	cond := meta.FindStatusCondition(fresh.Status.Conditions, networkingReadyCondition)
	require.NotNil(t, cond)
	assert.Equal(t, metav1.ConditionFalse, cond.Status)
	assert.Equal(t, "GatewayAPINotInstalled", cond.Reason)
	assert.NotEqual(t, "Running", fresh.Status.Phase)

	// Leaving gateway mode on such a cluster has nothing to clean up.
	updateInstance(t, c, func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Networking = tunnelInstance().Spec.Networking
	})
	reconcileOnce(t, r, "my-gamma")
	getObj(t, c, "my-gamma", fresh)
	assert.Equal(t, "tunnel", fresh.Status.NetworkingMode)
}

// Running pods are Degraded while the routing does not work.
func TestComputePhase_NetworkingNotReadyIsDegraded(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	instance.Spec.Redis.Enabled = boolPtr(false)
	instance.Status.ServerReadyReplicas = 1
	instance.Status.ClientReadyReplicas = 2
	assert.Equal(t, "Running", computePhase(instance))
	meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{Type: networkingReadyCondition, Status: metav1.ConditionUnknown, Reason: "RoutePending"})
	assert.Equal(t, "Running", computePhase(instance), "a pending verdict does not degrade")
	meta.SetStatusCondition(&instance.Status.Conditions, metav1.Condition{Type: networkingReadyCondition, Status: metav1.ConditionFalse, Reason: "TunnelNotConnected"})
	assert.Equal(t, "Degraded", computePhase(instance))
}

// Switching modes removes what the previous mode created.
func TestReconcile_NetworkingModeSwitchCleansUp(t *testing.T) {
	legacy := newTestInstance("my-gamma", "default")
	legacy.Spec.Client.ServerURL = ""
	legacy.Spec.Networking.Ingress = gammav1alpha1.IngressSpec{Enabled: true, Host: "gamma.example.com"}
	r, c := newFakeReconciler(legacy)

	// Legacy ingress manifest (no mode): the Ingress, as before.
	reconcileOnce(t, r, "my-gamma")
	assert.True(t, exists(t, c, "my-gamma", &networkingv1.Ingress{}))
	assert.False(t, exists(t, c, "my-gamma-cloudflared", &appsv1.Deployment{}))
	svc := &corev1.Service{}
	getObj(t, c, "my-gamma-server", svc)
	assert.Equal(t, corev1.ServiceAffinityClientIP, svc.Spec.SessionAffinity, "ingress mode keeps its affinity")
	cond := networkingCondition(t, c)
	require.NotNil(t, cond)
	assert.Equal(t, "IngressConfigured", cond.Reason)

	// → tunnel: the Ingress goes, cloudflared comes.
	updateInstance(t, c, func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Networking = tunnelInstance().Spec.Networking
		gi.Spec.Networking.Mode = gammav1alpha1.NetworkingModeTunnel
	})
	reconcileOnce(t, r, "my-gamma")
	assert.False(t, exists(t, c, "my-gamma", &networkingv1.Ingress{}))
	assert.True(t, exists(t, c, "my-gamma-cloudflared", &appsv1.Deployment{}))
	assert.True(t, exists(t, c, "my-gamma-cloudflared", &corev1.ConfigMap{}))
	assert.True(t, exists(t, c, "my-gamma-cloudflared", &policyv1.PodDisruptionBudget{}))
	getObj(t, c, "my-gamma-server", svc)
	assert.Equal(t, corev1.ServiceAffinityNone, svc.Spec.SessionAffinity)

	// → gateway: cloudflared goes, HTTPRoutes come.
	updateInstance(t, c, func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Networking = gatewayInstance().Spec.Networking
	})
	reconcileOnce(t, r, "my-gamma")
	assert.False(t, exists(t, c, "my-gamma-cloudflared", &appsv1.Deployment{}))
	assert.False(t, exists(t, c, "my-gamma-cloudflared", &corev1.ConfigMap{}))
	assert.False(t, exists(t, c, "my-gamma-cloudflared", &policyv1.PodDisruptionBudget{}))
	assert.True(t, httpRouteExists(t, c, "my-gamma"))

	// A foreign HTTPRoute with our labels but another owner survives.
	foreign := newHTTPRoute("someone-elses", "default")
	foreign.SetLabels(labelsForComponent(legacy, gatewayComponent))
	require.NoError(t, c.Create(context.Background(), foreign))

	// → none: the HTTPRoutes go (status remembers the gateway mode).
	updateInstance(t, c, func(gi *gammav1alpha1.GammaInstance) {
		gi.Spec.Networking = gammav1alpha1.NetworkingSpec{Mode: gammav1alpha1.NetworkingModeNone}
	})
	reconcileOnce(t, r, "my-gamma")
	assert.False(t, httpRouteExists(t, c, "my-gamma"))
	assert.True(t, httpRouteExists(t, c, "someone-elses"), "INF-15: only routes this instance controls")
	assert.Nil(t, networkingCondition(t, c))
	fresh := &gammav1alpha1.GammaInstance{}
	getObj(t, c, "my-gamma", fresh)
	assert.Equal(t, "none", fresh.Status.NetworkingMode)
	clientDeploy := &appsv1.Deployment{}
	getObj(t, c, "my-gamma-client", clientDeploy)
	assert.NotContains(t, envByName(clientDeploy.Spec.Template.Spec.Containers[0].Env), "GAMMA_SERVER_URL")
}

// Outside the gateway mode the operator never sends an HTTPRoute request.
func TestReconcile_NoHTTPRouteRequestsOutsideGatewayMode(t *testing.T) {
	legacy := newTestInstance("my-gamma", "default")
	legacy.Spec.Networking.Ingress = gammav1alpha1.IngressSpec{Enabled: true, Host: "gamma.example.com"}
	for name, instance := range map[string]*gammav1alpha1.GammaInstance{
		"none":    newTestInstance("my-gamma", "default"),
		"ingress": legacy,
		"tunnel":  tunnelInstance(),
	} {
		t.Run(name, func(t *testing.T) {
			r, _ := newFakeReconcilerWith(noGatewayAPICalls(t), instance)
			reconcileOnce(t, r, "my-gamma")
			reconcileOnce(t, r, "my-gamma")
		})
	}
}

func TestBuildServerEnv_ServerSettings(t *testing.T) {
	instance := newTestInstance("my-gamma", "default")
	plain := envByName(buildServerEnv(instance))
	for _, name := range []string{"MAX_ROOMS_PER_PROCESS", "ROOM_CREATE_PER_ADDRESS_LIMIT", "ROOM_CREATE_WINDOW_SECONDS",
		"MIN_CLIENT_VERSION", "APP_STORE_URL", "PLAY_STORE_URL", "CLIENT_IP_HEADER", "TRUSTED_PROXY_CIDRS"} {
		assert.NotContains(t, plain, name, "unset settings inject nothing")
	}

	instance.Spec.Server.MaxRoomsPerPod = int32Ptr(40)
	instance.Spec.Server.RoomCreateLimit = &gammav1alpha1.RoomCreateLimitSpec{PerAddress: int32Ptr(10), WindowSeconds: int32Ptr(600)}
	instance.Spec.Server.ClientUpdate = &gammav1alpha1.ClientUpdateSpec{
		MinVersion:   "1.4.0",
		AppStoreURL:  "https://apps.apple.com/app/id123",
		PlayStoreURL: "https://play.google.com/store/apps/details?id=io.gamma",
	}
	env := envByName(buildServerEnv(instance))
	assert.Equal(t, "40", env["MAX_ROOMS_PER_PROCESS"].Value)
	assert.Equal(t, "10", env["ROOM_CREATE_PER_ADDRESS_LIMIT"].Value)
	assert.Equal(t, "600", env["ROOM_CREATE_WINDOW_SECONDS"].Value)
	assert.Equal(t, "1.4.0", env["MIN_CLIENT_VERSION"].Value)
	assert.Equal(t, "https://apps.apple.com/app/id123", env["APP_STORE_URL"].Value)
	assert.Equal(t, "https://play.google.com/store/apps/details?id=io.gamma", env["PLAY_STORE_URL"].Value)

	// An explicit 0 (no cap / limit off) is passed through; a partial block
	// injects only what is set.
	instance.Spec.Server.MaxRoomsPerPod = int32Ptr(0)
	instance.Spec.Server.RoomCreateLimit = &gammav1alpha1.RoomCreateLimitSpec{PerAddress: int32Ptr(0)}
	instance.Spec.Server.ClientUpdate = &gammav1alpha1.ClientUpdateSpec{MinVersion: "2.0.0"}
	env = envByName(buildServerEnv(instance))
	assert.Equal(t, "0", env["MAX_ROOMS_PER_PROCESS"].Value)
	assert.Equal(t, "0", env["ROOM_CREATE_PER_ADDRESS_LIMIT"].Value)
	assert.NotContains(t, env, "ROOM_CREATE_WINDOW_SECONDS")
	assert.NotContains(t, env, "APP_STORE_URL")
	assert.NotContains(t, env, "PLAY_STORE_URL")
}

func TestClientAddressEnv(t *testing.T) {
	header := func(instance *gammav1alpha1.GammaInstance) []string {
		var values []string
		for _, e := range buildServerEnv(instance) {
			if e.Name == "CLIENT_IP_HEADER" {
				values = append(values, e.Value)
			}
		}
		return values
	}
	assert.Equal(t, []string{"cf-connecting-ip"}, header(tunnelInstance()))
	assert.Equal(t, []string{"x-forwarded-for"}, header(gatewayInstance()))
	behindCF := gatewayInstance()
	behindCF.Spec.Networking.Gateway.BehindCloudflare = true
	assert.Equal(t, []string{"cf-connecting-ip"}, header(behindCF))

	legacy := newTestInstance("my-gamma", "default")
	legacy.Spec.Networking.Ingress = gammav1alpha1.IngressSpec{Enabled: true, Host: "gamma.example.com"}
	assert.Empty(t, header(legacy), "the deprecated ingress mode is left as it was")
	assert.Empty(t, header(newTestInstance("my-gamma", "default")))

	// The user's own value replaces the operator's (no duplicate entry).
	override := tunnelInstance()
	override.Spec.Server.Env = []corev1.EnvVar{{Name: "CLIENT_IP_HEADER", Value: "x-real-ip"}}
	assert.Equal(t, []string{"x-real-ip"}, header(override))
	override.Spec.Server.SecretEnvVars = []gammav1alpha1.SecretEnvVar{{Name: "TRUSTED_PROXY_CIDRS", SecretName: "s", SecretKey: "k"}}
	count := 0
	for _, e := range buildServerEnv(override) {
		if e.Name == "TRUSTED_PROXY_CIDRS" {
			count++
			assert.NotNil(t, e.ValueFrom, "only the user's secret-sourced value")
		}
	}
	assert.Equal(t, 1, count)
}

// D11: a mode without its settings (stored before the CEL rules, or created
// without admission) is a permanent error, not a panic or a retry loop.
func TestReconcile_NetworkingModeWithoutSettingsFails(t *testing.T) {
	for name, networking := range map[string]gammav1alpha1.NetworkingSpec{
		"tunnel without tunnel":  {Mode: gammav1alpha1.NetworkingModeTunnel, Host: "gamma.example.com"},
		"tunnel without host":    {Tunnel: tunnelInstance().Spec.Networking.Tunnel},
		"gateway without parent": {Mode: gammav1alpha1.NetworkingModeGateway, Host: "gamma.example.com"},
	} {
		t.Run(name, func(t *testing.T) {
			instance := newTestInstance("my-gamma", "default")
			instance.Spec.Networking = networking
			r, c := newFakeReconciler(instance)
			result, err := r.Reconcile(context.Background(), reconcile.Request{
				NamespacedName: types.NamespacedName{Name: "my-gamma", Namespace: "default"},
			})
			require.NoError(t, err, "no requeue: only a spec edit can fix it")
			assert.Zero(t, result.RequeueAfter)
			fresh := &gammav1alpha1.GammaInstance{}
			getObj(t, c, "my-gamma", fresh)
			assert.Equal(t, "Failed", fresh.Status.Phase)
			cond := meta.FindStatusCondition(fresh.Status.Conditions, networkingReadyCondition)
			require.NotNil(t, cond)
			assert.Equal(t, "ReconcileFailed", cond.Reason)
		})
	}
}

func TestReconcile_ServerStatefulSetSpreadsAcrossNodes(t *testing.T) {
	r, c := newFakeReconciler(tunnelInstance())
	reconcileOnce(t, r, "my-gamma")
	sts := &appsv1.StatefulSet{}
	getObj(t, c, "my-gamma-server", sts)
	spread := sts.Spec.Template.Spec.TopologySpreadConstraints
	require.Len(t, spread, 1)
	assert.Equal(t, int32(1), spread[0].MaxSkew)
	assert.Equal(t, "kubernetes.io/hostname", spread[0].TopologyKey)
	assert.Equal(t, corev1.DoNotSchedule, spread[0].WhenUnsatisfiable)
	assert.Equal(t, "server", spread[0].LabelSelector.MatchLabels["app.kubernetes.io/component"])
	assert.Empty(t, spread[0].MatchLabelKeys, "a StatefulSet's replacement pod spreads against its siblings")
	require.NotNil(t, spread[0].NodeTaintsPolicy)
	assert.Equal(t, corev1.NodeInclusionPolicyHonor, *spread[0].NodeTaintsPolicy, "a cordoned node does not strand pods")
	assert.Nil(t, sts.Spec.Template.Spec.Affinity, "no required (or preferred) anti-affinity: more pods than nodes still schedule")
}
