//go:build envtest

/*
 * INF-01: envtest runs kube-apiserver with --authorization-mode=RBAC, so this
 * suite reconciles a GammaInstance AS the operator's ServiceAccount, holding
 * exactly the permissions the Helm chart grants (clusterrole.yaml rendered for
 * the default release). The fake-client suite and the admin envtest client
 * bypass RBAC entirely, which is how a missing `bind` verb (every reconcile
 * Forbidden at step 0) went unnoticed.
 *
 * Run with:  make test-envtest   (from operator/)
 */
package controller

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	appsv1 "k8s.io/api/apps/v1"
	corev1 "k8s.io/api/core/v1"
	policyv1 "k8s.io/api/policy/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	apiextensionsv1 "k8s.io/apiextensions-apiserver/pkg/apis/apiextensions/v1"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/api/meta"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	"k8s.io/client-go/rest"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/envtest"
	"sigs.k8s.io/controller-runtime/pkg/reconcile"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

const (
	rbacTestOperatorNS = "gamma-system"
	rbacTestOperatorSA = "gamma-operator"
)

// standInHTTPRouteCRD is a schemaless HTTPRoute CRD: enough for the
// apiserver to serve gateway.networking.k8s.io/v1 HTTPRoutes (RBAC, labels,
// owner references), without the Gateway API's own validation.
func standInHTTPRouteCRD() *apiextensionsv1.CustomResourceDefinition {
	preserve := true
	return &apiextensionsv1.CustomResourceDefinition{
		ObjectMeta: metav1.ObjectMeta{
			Name: "httproutes.gateway.networking.k8s.io",
			// *.k8s.io groups need this annotation (the real CRDs carry it).
			Annotations: map[string]string{"api-approved.kubernetes.io": "https://github.com/kubernetes-sigs/gateway-api"},
		},
		Spec: apiextensionsv1.CustomResourceDefinitionSpec{
			Group: "gateway.networking.k8s.io",
			Names: apiextensionsv1.CustomResourceDefinitionNames{
				Plural: "httproutes", Singular: "httproute", Kind: "HTTPRoute", ListKind: "HTTPRouteList",
			},
			Scope: apiextensionsv1.NamespaceScoped,
			Versions: []apiextensionsv1.CustomResourceDefinitionVersion{{
				Name: "v1", Served: true, Storage: true,
				Schema: &apiextensionsv1.CustomResourceValidation{OpenAPIV3Schema: &apiextensionsv1.JSONSchemaProps{
					Type: "object", XPreserveUnknownFields: &preserve,
				}},
				Subresources: &apiextensionsv1.CustomResourceSubresources{Status: &apiextensionsv1.CustomResourceSubresourceStatus{}},
			}},
		},
	}
}

// impersonatingClient returns a client acting as the given ServiceAccount.
func impersonatingClient(t *testing.T, cfg *rest.Config, ns, sa string) client.Client {
	t.Helper()
	impersonated := rest.CopyConfig(cfg)
	impersonated.Impersonate = rest.ImpersonationConfig{
		UserName: "system:serviceaccount:" + ns + ":" + sa,
		Groups:   []string{"system:serviceaccounts", "system:serviceaccounts:" + ns, "system:authenticated"},
	}
	cli, err := client.New(impersonated, client.Options{Scheme: newScheme()})
	require.NoError(t, err)
	return cli
}

// reconcileUntilSettled retries Reconcile while RBAC grants propagate (the
// apiserver authorizer watches RoleBindings, so a binding created in step 0
// can take a moment to apply to step 1). Returns the last error.
func reconcileUntilSettled(r *GammaInstanceReconciler, key types.NamespacedName) error {
	var err error
	for attempt := 0; attempt < 20; attempt++ {
		if _, err = r.Reconcile(context.Background(), reconcile.Request{NamespacedName: key}); err == nil {
			return nil
		}
		time.Sleep(500 * time.Millisecond)
	}
	return err
}

func TestEnvtest_HelmRBACAllowsReconcile(t *testing.T) {
	env := &envtest.Environment{
		CRDDirectoryPaths:     []string{"../../../k8s/crds"},
		ErrorIfCRDPathMissing: true,
	}
	cfg, err := env.Start()
	require.NoError(t, err, "envtest.Start failed — is KUBEBUILDER_ASSETS set? Run `make test-envtest`")
	t.Cleanup(func() { _ = env.Stop() })

	ctx := context.Background()
	admin, err := client.New(cfg, client.Options{Scheme: newScheme()})
	require.NoError(t, err)

	t.Setenv("POD_NAMESPACE", rbacTestOperatorNS)
	t.Setenv("OPERATOR_SERVICE_ACCOUNT", rbacTestOperatorSA)
	t.Setenv("OPERATOR_RESOURCES_CLUSTER_ROLE", helmFullname+"-resources")

	for _, ns := range []string{rbacTestOperatorNS, "tenant-a", "tenant-b"} {
		require.NoError(t, admin.Create(ctx, &corev1.Namespace{ObjectMeta: metav1.ObjectMeta{Name: ns}}))
	}

	// Install the chart's ClusterRoles exactly as rendered, bind the cluster
	// role to the operator SA (clusterrolebinding.yaml).
	roles := loadHelmClusterRoles(t)
	for _, role := range roles {
		require.NoError(t, admin.Create(ctx, role.DeepCopy()))
	}
	require.NoError(t, admin.Create(ctx, &rbacv1.ClusterRoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: helmFullname},
		RoleRef:    rbacv1.RoleRef{APIGroup: "rbac.authorization.k8s.io", Kind: "ClusterRole", Name: helmFullname},
		Subjects:   []rbacv1.Subject{{Kind: "ServiceAccount", Name: rbacTestOperatorSA, Namespace: rbacTestOperatorNS}},
	}))

	// 1. With the chart's RBAC, the operator reconciles an instance in a
	//    namespace it had no write access to before (self-provisioned
	//    RoleBinding → -resources role).
	instance := validEnvtestInstance("rbac", "tenant-a")
	require.NoError(t, admin.Create(ctx, instance))
	operator := impersonatingClient(t, cfg, rbacTestOperatorNS, rbacTestOperatorSA)
	r := &GammaInstanceReconciler{Client: operator, Scheme: newScheme()}
	require.NoError(t, reconcileUntilSettled(r, types.NamespacedName{Name: "rbac", Namespace: "tenant-a"}),
		"the Helm-installed operator must be able to reconcile")
	require.NoError(t, admin.Get(ctx, types.NamespacedName{Name: "rbac-server", Namespace: "tenant-a"}, &appsv1.Deployment{}))
	require.NoError(t, admin.Get(ctx, types.NamespacedName{Name: "rbac-operator-rbac", Namespace: "tenant-a"}, &rbacv1.RoleBinding{}))

	//    Per-pod routing (two server pods behind the Ingress) needs the
	//    StatefulSet, per-pod Services (listed for cleanup), a PDB and the
	//    Ingress — all within the chart's RBAC.
	perPod := validEnvtestInstance("rbac-perpod", "tenant-a")
	twoPods := int32(2)
	perPod.Spec.Server.Replicas = &twoPods
	perPod.Spec.Networking.Ingress = gammav1alpha1.IngressSpec{Enabled: true, Host: "gamma.example.com"}
	require.NoError(t, admin.Create(ctx, perPod))
	require.NoError(t, reconcileUntilSettled(r, types.NamespacedName{Name: "rbac-perpod", Namespace: "tenant-a"}),
		"the Helm-installed operator must be able to reconcile per-pod routing")
	require.NoError(t, admin.Get(ctx, types.NamespacedName{Name: "rbac-perpod-server", Namespace: "tenant-a"}, &appsv1.StatefulSet{}))
	require.NoError(t, admin.Get(ctx, types.NamespacedName{Name: "rbac-perpod-server-1", Namespace: "tenant-a"}, &corev1.Service{}))
	require.NoError(t, admin.Get(ctx, types.NamespacedName{Name: "rbac-perpod-server", Namespace: "tenant-a"}, &policyv1.PodDisruptionBudget{}))

	//    TTS with clip storage in the in-cluster object store: SeaweedFS with
	//    its PVC, generated Secret and NetworkPolicy, all within the chart's
	//    RBAC (TTS itself adds nothing but server env).
	clips := validEnvtestInstance("rbac-clips", "tenant-a")
	clips.Spec.TTS = gammav1alpha1.TTSSpec{
		Engine:      gammav1alpha1.TTSEngineAzure,
		Azure:       gammav1alpha1.TTSAzureSpec{Region: "eastus"},
		SecretRef:   &gammav1alpha1.TTSSecretRef{Name: "gamma-tts"},
		ObjectStore: gammav1alpha1.TTSObjectStoreSpec{Enabled: true},
	}
	require.NoError(t, admin.Create(ctx, clips))
	require.NoError(t, reconcileUntilSettled(r, types.NamespacedName{Name: "rbac-clips", Namespace: "tenant-a"}),
		"the Helm-installed operator must be able to reconcile the object store")
	require.NoError(t, admin.Get(ctx, types.NamespacedName{Name: "rbac-clips-object-store", Namespace: "tenant-a"}, &appsv1.Deployment{}))
	require.NoError(t, admin.Get(ctx, types.NamespacedName{Name: "rbac-clips-object-store-data", Namespace: "tenant-a"}, &corev1.PersistentVolumeClaim{}))

	//    Tunnel mode: the cloudflared Deployment, its ConfigMap and PDB, all
	//    within the chart's RBAC.
	tunnelTwoPods := int32(2)
	tunnelGI := validEnvtestInstance("rbac-tunnel", "tenant-a")
	tunnelGI.Spec.Server.Replicas = &tunnelTwoPods
	tunnelGI.Spec.Networking = gammav1alpha1.NetworkingSpec{
		Host: "gamma.example.com",
		Tunnel: &gammav1alpha1.TunnelSpec{
			TunnelID:             "6ff42ae2-765d-4adf-8112-31c55c1551ef",
			CredentialsSecretRef: gammav1alpha1.TunnelCredentialsSecretRef{Name: "gamma-tunnel"},
		},
	}
	require.NoError(t, admin.Create(ctx, tunnelGI))
	require.NoError(t, reconcileUntilSettled(r, types.NamespacedName{Name: "rbac-tunnel", Namespace: "tenant-a"}),
		"the Helm-installed operator must be able to reconcile tunnel mode")
	require.NoError(t, admin.Get(ctx, types.NamespacedName{Name: "rbac-tunnel-cloudflared", Namespace: "tenant-a"}, &appsv1.Deployment{}))
	require.NoError(t, admin.Get(ctx, types.NamespacedName{Name: "rbac-tunnel-cloudflared", Namespace: "tenant-a"}, &corev1.ConfigMap{}))
	require.NoError(t, admin.Get(ctx, types.NamespacedName{Name: "rbac-tunnel-cloudflared", Namespace: "tenant-a"}, &policyv1.PodDisruptionBudget{}))

	//    Gateway mode on a cluster without the Gateway API CRDs (envtest has
	//    none): the reconcile succeeds and says so in a condition.
	gatewayGI := validEnvtestInstance("rbac-gateway", "tenant-a")
	gatewayGI.Spec.Server.Replicas = &tunnelTwoPods
	gatewayGI.Spec.Networking = gammav1alpha1.NetworkingSpec{
		Mode:    gammav1alpha1.NetworkingModeGateway,
		Host:    "gamma.example.com",
		Gateway: &gammav1alpha1.GatewaySpec{ParentRef: gammav1alpha1.GatewayParentRef{Name: "public", Namespace: "gateway-system"}},
	}
	require.NoError(t, admin.Create(ctx, gatewayGI))
	gatewayKey := types.NamespacedName{Name: "rbac-gateway", Namespace: "tenant-a"}
	require.NoError(t, reconcileUntilSettled(r, gatewayKey), "missing Gateway API CRDs must not fail the reconcile")
	fresh := &gammav1alpha1.GammaInstance{}
	require.NoError(t, admin.Get(ctx, gatewayKey, fresh))
	cond := meta.FindStatusCondition(fresh.Status.Conditions, networkingReadyCondition)
	require.NotNil(t, cond)
	require.Equal(t, "GatewayAPINotInstalled", cond.Reason)
	require.NoError(t, admin.Get(ctx, types.NamespacedName{Name: "rbac-gateway-server", Namespace: "tenant-a"}, &appsv1.StatefulSet{}),
		"the rest of the instance still deploys")

	//    With an HTTPRoute CRD installed (a schemaless stand-in for the Gateway
	//    API's), the same operator — RESTMapper included — picks it up and
	//    manages the routes within the chart's RBAC, and removes them when the
	//    instance leaves gateway mode.
	_, err = envtest.InstallCRDs(cfg, envtest.CRDInstallOptions{CRDs: []*apiextensionsv1.CustomResourceDefinition{standInHTTPRouteCRD()}})
	require.NoError(t, err)
	require.NoError(t, reconcileUntilSettled(r, gatewayKey))
	for _, name := range []string{"rbac-gateway", "rbac-gateway-server-0", "rbac-gateway-server-1"} {
		require.NoError(t, admin.Get(ctx, types.NamespacedName{Name: name, Namespace: "tenant-a"}, newHTTPRoute(name, "tenant-a")), name)
	}
	require.NoError(t, admin.Get(ctx, gatewayKey, fresh))
	require.Equal(t, "RoutePending", meta.FindStatusCondition(fresh.Status.Conditions, networkingReadyCondition).Reason,
		"no Gateway controller has answered")
	fresh.Spec.Networking = tunnelGI.Spec.Networking
	require.NoError(t, admin.Update(ctx, fresh))
	require.NoError(t, reconcileUntilSettled(r, gatewayKey))
	err = admin.Get(ctx, types.NamespacedName{Name: "rbac-gateway", Namespace: "tenant-a"}, newHTTPRoute("rbac-gateway", "tenant-a"))
	require.True(t, apierrors.IsNotFound(err), "leaving gateway mode deletes the HTTPRoutes, got: %v", err)

	// 2. Negative control: the same cluster role WITHOUT the bind rule is
	//    rejected by escalation prevention at step 0 — the INF-01 failure.
	noBind := roles[helmFullname].DeepCopy()
	noBind.ObjectMeta = metav1.ObjectMeta{Name: "gamma-operator-nobind"}
	filtered := noBind.Rules[:0]
	for _, rule := range noBind.Rules {
		isBind := false
		for _, v := range rule.Verbs {
			if v == "bind" {
				isBind = true
			}
		}
		if !isBind {
			filtered = append(filtered, rule)
		}
	}
	noBind.Rules = filtered
	require.NoError(t, admin.Create(ctx, noBind))
	require.NoError(t, admin.Create(ctx, &rbacv1.ClusterRoleBinding{
		ObjectMeta: metav1.ObjectMeta{Name: "gamma-operator-nobind"},
		RoleRef:    rbacv1.RoleRef{APIGroup: "rbac.authorization.k8s.io", Kind: "ClusterRole", Name: noBind.Name},
		Subjects:   []rbacv1.Subject{{Kind: "ServiceAccount", Name: "nobind", Namespace: rbacTestOperatorNS}},
	}))
	t.Setenv("OPERATOR_SERVICE_ACCOUNT", "nobind")
	second := validEnvtestInstance("nobind", "tenant-b")
	require.NoError(t, admin.Create(ctx, second))
	noBindOperator := impersonatingClient(t, cfg, rbacTestOperatorNS, "nobind")
	_, err = (&GammaInstanceReconciler{Client: noBindOperator, Scheme: newScheme()}).Reconcile(ctx,
		reconcile.Request{NamespacedName: types.NamespacedName{Name: "nobind", Namespace: "tenant-b"}})
	require.Error(t, err)
	require.True(t, apierrors.IsForbidden(err), "without bind the RoleBinding create must be Forbidden, got: %v", err)
}
