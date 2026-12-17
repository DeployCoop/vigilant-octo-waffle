{{/*
Expand the name of the chart.
*/}}
{{- define "boltbooks.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/*
Create a default fully qualified app name.
*/}}
{{- define "boltbooks.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{- define "boltbooks.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "boltbooks.labels" -}}
helm.sh/chart: {{ include "boltbooks.chart" . }}
{{ include "boltbooks.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "boltbooks.selectorLabels" -}}
app.kubernetes.io/name: {{ include "boltbooks.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "boltbooks.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "boltbooks.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{/*
Fail closed on incomplete Supabase configuration. Local-only mode must be
chosen explicitly with supabase.enabled=false.
*/}}
{{- define "boltbooks.validate" -}}
{{- if and .Values.supabase.enabled (not .Values.supabase.existingSecret) }}
{{- if not .Values.supabase.url }}
{{- fail "supabase.url is required when supabase.enabled=true (or set supabase.existingSecret, or supabase.enabled=false for local-only mode)" }}
{{- end }}
{{- if not .Values.supabase.publishableKey }}
{{- fail "supabase.publishableKey is required when supabase.enabled=true (publishable or legacy anon key only; never a service-role/secret key)" }}
{{- end }}
{{- end }}
{{- if and .Values.autoscaling.enabled (lt .Values.autoscaling.maxReplicas .Values.autoscaling.minReplicas) }}
{{- fail "autoscaling.maxReplicas must be >= autoscaling.minReplicas" }}
{{- end }}
{{- end }}
