package controller

import (
	"strconv"

	corev1 "k8s.io/api/core/v1"

	gammav1alpha1 "github.com/JUSTINWMYLES/gamma/operator/api/v1alpha1"
)

// buildTTSEnv returns the News Broadcast speech env for the game server
// container. The server calls the cloud speech API itself and keeps the clips
// in memory, so there is nothing to deploy: the operator only configures it.
//
// With tts.engine none (the default) nothing is injected at all, and the
// server runs News Broadcast with captions only. The API key always comes
// from the user's Secret through a secretKeyRef, so it never appears in the
// pod spec. The key is not optional: a missing Secret or key keeps the server
// pod from starting, rather than silently running without speech.
func buildTTSEnv(instance *gammav1alpha1.GammaInstance) []corev1.EnvVar {
	tts := &instance.Spec.TTS
	if !tts.IsEnabled() {
		return nil
	}

	env := []corev1.EnvVar{{Name: "TTS_ENGINE", Value: tts.EngineValue()}}
	switch tts.EngineValue() {
	case gammav1alpha1.TTSEngineAzure:
		if tts.SecretRef != nil {
			env = append(env, secretKeyEnvVar("AZURE_SPEECH_KEY", tts.SecretRef.Name, tts.SecretRef.AzureKeyName()))
		}
		if tts.Azure.Region != "" {
			env = append(env, corev1.EnvVar{Name: "AZURE_SPEECH_REGION", Value: tts.Azure.Region})
		}
		if tts.Azure.Endpoint != "" {
			env = append(env, corev1.EnvVar{Name: "AZURE_SPEECH_ENDPOINT", Value: tts.Azure.Endpoint})
		}
	case gammav1alpha1.TTSEngineGoogle:
		if tts.SecretRef != nil {
			env = append(env, secretKeyEnvVar("GOOGLE_TTS_API_KEY", tts.SecretRef.Name, tts.SecretRef.GoogleKeyName()))
		}
	}

	if tts.DailyCharLimit > 0 {
		env = append(env, corev1.EnvVar{Name: "TTS_DAILY_CHAR_LIMIT", Value: strconv.FormatInt(tts.DailyCharLimit, 10)})
	}
	if tts.RequestsPerMinute > 0 {
		env = append(env, corev1.EnvVar{Name: "TTS_REQUESTS_PER_MINUTE", Value: strconv.FormatInt(int64(tts.RequestsPerMinute), 10)})
	}

	// Optional clip storage in the shared object store (in-cluster SeaweedFS
	// or the external bucket service).
	if tts.UsesObjectStore() {
		env = append(env, objectStoreClientEnv(instance, "TTS_OBJECT_STORE_")...)
		env = append(env,
			corev1.EnvVar{Name: "TTS_OBJECT_STORE_BUCKET", Value: tts.ObjectStore.BucketNameValue()},
			corev1.EnvVar{Name: "TTS_OBJECT_STORE_PREFIX", Value: tts.ObjectStore.PrefixValue()},
		)
	}
	return env
}

// secretKeyEnvVar returns an env var sourced from one key of a Secret.
func secretKeyEnvVar(name, secretName, key string) corev1.EnvVar {
	return corev1.EnvVar{
		Name: name,
		ValueFrom: &corev1.EnvVarSource{
			SecretKeyRef: &corev1.SecretKeySelector{
				LocalObjectReference: corev1.LocalObjectReference{Name: secretName},
				Key:                  key,
			},
		},
	}
}

func boolString(value bool) string {
	if value {
		return "true"
	}
	return "false"
}
