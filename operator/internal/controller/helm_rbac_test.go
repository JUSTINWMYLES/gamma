package controller

import (
	"bufio"
	"bytes"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	rbacv1 "k8s.io/api/rbac/v1"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"
)

// helmFullname is what `gamma-operator.fullname` renders to for the default
// release name used throughout the docs (`helm install gamma-operator ...`).
const helmFullname = "gamma-operator"

var (
	helmIncludeFullname = regexp.MustCompile(`\{\{-?\s*include "gamma-operator\.fullname" \.\s*-?\}\}`)
	helmControlLine     = regexp.MustCompile(`^\s*\{\{-?\s*(if|end)\b.*\}\}\s*$`)
	helmLabelsLine      = regexp.MustCompile(`^\s*\{\{-?\s*include "gamma-operator\.labels".*\}\}\s*$`)
)

// loadHelmClusterRoles renders helm/gamma-operator/templates/clusterrole.yaml
// for the default release with a tiny pre-processor (the template only uses
// the fullname/labels includes and an rbac.create guard) and decodes the
// ClusterRoles, keyed by name.
func loadHelmClusterRoles(t *testing.T) map[string]*rbacv1.ClusterRole {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("..", "..", "..", "helm", "gamma-operator", "templates", "clusterrole.yaml"))
	require.NoError(t, err)

	var rendered bytes.Buffer
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		line := scanner.Text()
		if helmControlLine.MatchString(line) || helmLabelsLine.MatchString(line) {
			continue
		}
		line = helmIncludeFullname.ReplaceAllString(line, helmFullname)
		require.NotContains(t, line, "{{", "clusterrole.yaml uses a template construct this test cannot render: %q", line)
		rendered.WriteString(line + "\n")
	}
	require.NoError(t, scanner.Err())

	roles := map[string]*rbacv1.ClusterRole{}
	decoder := utilyaml.NewYAMLOrJSONDecoder(&rendered, 4096)
	for {
		role := &rbacv1.ClusterRole{}
		if err := decoder.Decode(role); err != nil {
			if err == io.EOF {
				break
			}
			require.NoError(t, err)
		}
		if role.Name == "" {
			continue
		}
		roles[role.Name] = role
	}
	require.Contains(t, roles, helmFullname)
	require.Contains(t, roles, helmFullname+"-resources")
	return roles
}

type rbacPermission struct {
	group, resource, verb, resourceName string
}

func expandRules(rules []rbacv1.PolicyRule) map[rbacPermission]bool {
	out := map[rbacPermission]bool{}
	for _, rule := range rules {
		names := rule.ResourceNames
		if len(names) == 0 {
			names = []string{""}
		}
		for _, g := range rule.APIGroups {
			for _, res := range rule.Resources {
				for _, v := range rule.Verbs {
					for _, n := range names {
						out[rbacPermission{g, res, v, n}] = true
					}
				}
			}
		}
	}
	return out
}

// INF-01: the operator's cluster role must hold `bind` on exactly the
// `-resources` ClusterRole, or RBAC escalation prevention rejects the
// per-namespace RoleBinding it self-provisions (reconcile step 0).
func TestHelmClusterRoleGrantsBindOnResourcesRole(t *testing.T) {
	roles := loadHelmClusterRoles(t)
	main := expandRules(roles[helmFullname].Rules)

	assert.True(t, main[rbacPermission{"rbac.authorization.k8s.io", "clusterroles", "bind", helmFullname + "-resources"}],
		"cluster role must grant bind on the -resources ClusterRole")
	for perm := range main {
		if perm.resource == "clusterroles" {
			assert.Equal(t, helmFullname+"-resources", perm.resourceName,
				"clusterroles permissions must be resourceNames-scoped to the -resources role, got %+v", perm)
			assert.Equal(t, "bind", perm.verb, "only bind is needed on clusterroles, got %+v", perm)
		}
		assert.NotEqual(t, "escalate", perm.verb, "escalate is never needed (bind suffices)")
	}

	// The RoleBinding the operator creates names the role the chart injects
	// via OPERATOR_RESOURCES_CLUSTER_ROLE; keep the default aligned too.
	deployment, err := os.ReadFile(filepath.Join("..", "..", "..", "helm", "gamma-operator", "templates", "deployment.yaml"))
	require.NoError(t, err)
	assert.Contains(t, string(deployment), `printf "%s-resources" (include "gamma-operator.fullname" .)`)
	assert.Equal(t, helmFullname+"-resources", operatorResourcesClusterRole())

	// Every write verb lives in the per-namespace role, and the cluster role
	// can read (get/list/watch) everything the per-namespace role writes.
	resources := expandRules(roles[helmFullname+"-resources"].Rules)
	for perm := range resources {
		for _, verb := range []string{"get", "list", "watch"} {
			assert.True(t, main[rbacPermission{perm.group, perm.resource, verb, ""}],
				"cluster role must %s %s/%s (written via the -resources role)", verb, perm.group, perm.resource)
		}
	}
}

var rbacMarker = regexp.MustCompile(`^//\s*\+kubebuilder:rbac:(.*)$`)

// parseRBACMarkers reads the +kubebuilder:rbac markers on the reconciler.
func parseRBACMarkers(t *testing.T) map[rbacPermission]bool {
	t.Helper()
	src, err := os.ReadFile("gammainstance_controller.go")
	require.NoError(t, err)
	out := map[rbacPermission]bool{}
	for _, line := range strings.Split(string(src), "\n") {
		m := rbacMarker.FindStringSubmatch(strings.TrimSpace(line))
		if m == nil {
			continue
		}
		fields := map[string][]string{}
		for _, kv := range strings.Split(m[1], ",") {
			parts := strings.SplitN(kv, "=", 2)
			require.Len(t, parts, 2, "malformed marker field %q", kv)
			fields[parts[0]] = strings.Split(strings.Trim(parts[1], `"`), ";")
		}
		names := fields["resourceNames"]
		if len(names) == 0 {
			names = []string{""}
		}
		for _, g := range fields["groups"] {
			for _, res := range fields["resources"] {
				for _, v := range fields["verbs"] {
					for _, n := range names {
						out[rbacPermission{g, res, v, n}] = true
					}
				}
			}
		}
	}
	require.NotEmpty(t, out)
	return out
}

// INF-01/DOC-04: the kubebuilder markers (the union of what the reconciler
// uses) and the Helm chart (which splits it into a cluster read role and the
// per-namespace write role) must stay in sync — every marker permission must
// be granted by one of the two Helm ClusterRoles, and vice versa.
func TestRBACMarkersCoverHelmChart(t *testing.T) {
	roles := loadHelmClusterRoles(t)
	helm := expandRules(roles[helmFullname].Rules)
	for perm := range expandRules(roles[helmFullname+"-resources"].Rules) {
		helm[perm] = true
	}
	markers := parseRBACMarkers(t)

	for perm := range markers {
		assert.True(t, helm[perm], "kubebuilder marker permission %+v is not granted by the Helm chart", perm)
	}
	for perm := range helm {
		assert.True(t, markers[perm], "Helm chart grants %+v but no kubebuilder marker declares it", perm)
	}
}
