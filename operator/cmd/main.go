// Package main is the entry point for the Gamma operator controller-manager.
package main

import (
	"flag"
	"os"

	corev1 "k8s.io/api/core/v1"
	rbacv1 "k8s.io/api/rbac/v1"
	"k8s.io/apimachinery/pkg/labels"
	"k8s.io/apimachinery/pkg/runtime"
	utilruntime "k8s.io/apimachinery/pkg/util/runtime"
	clientgoscheme "k8s.io/client-go/kubernetes/scheme"
	ctrl "sigs.k8s.io/controller-runtime"
	"sigs.k8s.io/controller-runtime/pkg/cache"
	"sigs.k8s.io/controller-runtime/pkg/client"
	"sigs.k8s.io/controller-runtime/pkg/healthz"
	"sigs.k8s.io/controller-runtime/pkg/log/zap"
	metricsserver "sigs.k8s.io/controller-runtime/pkg/metrics/server"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
	"github.com/JUSTINWMYLES/gamma/operator/internal/controller"
)

var (
	scheme   = runtime.NewScheme()
	setupLog = ctrl.Log.WithName("setup")
)

func init() {
	utilruntime.Must(clientgoscheme.AddToScheme(scheme))
	utilruntime.Must(gammav1alpha1.AddToScheme(scheme))
}

func main() {
	var metricsAddr string
	var enableLeaderElection bool
	var probeAddr string

	flag.StringVar(&metricsAddr, "metrics-bind-address", ":8080", "The address the metric endpoint binds to.")
	flag.StringVar(&probeAddr, "health-probe-bind-address", ":8081", "The address the probe endpoint binds to.")
	flag.BoolVar(&enableLeaderElection, "leader-elect", false,
		"Enable leader election for controller manager. "+
			"Enabling this will ensure there is only one active controller manager.")

	// D46: Development:true in production enables stack traces on every warn
	// and a debug console encoder — noisy and more expensive. Default to
	// production mode; operators can still pass --zap-devel=true if they want
	// the development encoder.
	opts := zap.Options{Development: false}
	opts.BindFlags(flag.CommandLine)
	if zapLogLevel := flag.CommandLine.Lookup("zap-log-level"); zapLogLevel != nil {
		flag.Var(zapLogLevel.Value, "log-level", "Deprecated alias for --zap-log-level.")
	}
	flag.Parse()

	ctrl.SetLogger(zap.New(zap.UseFlagOptions(&opts)))

	// INF-09: the operator only ever reads Secrets and RoleBindings it created
	// itself, but controller-runtime's cached client lazily starts a
	// CLUSTER-WIDE informer for every type it reads — i.e. an in-memory copy
	// of every Secret in the cluster (memory + blast radius). Restrict those
	// informers to operator-managed objects (every managed object carries
	// labelsForComponent's managed-by label). User-supplied Secrets
	// (tts.secretRef, objectStore.credentials.secretRef,
	// objectStore.external.secretRef, server.secretEnvVars) are only
	// referenced by name in pod env, never read by the operator.
	managedByOperator := labels.SelectorFromSet(labels.Set{"app.kubernetes.io/managed-by": "gamma-operator"})

	mgr, err := ctrl.NewManager(ctrl.GetConfigOrDie(), ctrl.Options{
		Scheme: scheme,
		Metrics: metricsserver.Options{
			BindAddress: metricsAddr,
		},
		HealthProbeBindAddress: probeAddr,
		LeaderElection:         enableLeaderElection,
		LeaderElectionID:       "gamma-operator-leader-election",
		Cache: cache.Options{
			ByObject: map[client.Object]cache.ByObject{
				&corev1.Secret{}:      {Label: managedByOperator},
				&rbacv1.RoleBinding{}: {Label: managedByOperator},
			},
		},
	})
	if err != nil {
		setupLog.Error(err, "unable to start manager")
		os.Exit(1)
	}

	if err = (&controller.GammaInstanceReconciler{
		Client:    mgr.GetClient(),
		Scheme:    mgr.GetScheme(),
		APIReader: mgr.GetAPIReader(),
	}).SetupWithManager(mgr); err != nil {
		setupLog.Error(err, "unable to create controller", "controller", "GammaInstance")
		os.Exit(1)
	}

	if err := mgr.AddHealthzCheck("healthz", healthz.Ping); err != nil {
		setupLog.Error(err, "unable to set up health check")
		os.Exit(1)
	}
	if err := mgr.AddReadyzCheck("readyz", healthz.Ping); err != nil {
		setupLog.Error(err, "unable to set up ready check")
		os.Exit(1)
	}

	setupLog.Info("starting manager")
	if err := mgr.Start(ctrl.SetupSignalHandler()); err != nil {
		setupLog.Error(err, "problem running manager")
		os.Exit(1)
	}
}
