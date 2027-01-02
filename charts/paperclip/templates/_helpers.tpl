{{- define "paperclip.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "paperclip.fullname" -}}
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

{{- define "paperclip.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "paperclip.labels" -}}
helm.sh/chart: {{ include "paperclip.chart" . }}
{{ include "paperclip.selectorLabels" . }}
{{- if .Chart.AppVersion }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
{{- end }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{- define "paperclip.selectorLabels" -}}
app.kubernetes.io/name: {{ include "paperclip.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{- define "paperclip.postgresFullname" -}}
{{- printf "%s-postgres" (include "paperclip.fullname" .) | trunc 63 | trimSuffix "-" }}
{{- end }}

{{- define "paperclip.serviceAccountName" -}}
{{- if .Values.serviceAccount.create }}
{{- default (include "paperclip.fullname" .) .Values.serviceAccount.name }}
{{- else }}
{{- default "default" .Values.serviceAccount.name }}
{{- end }}
{{- end }}

{{- define "paperclip.validate" -}}
{{- if and (gt (int .Values.replicaCount) 1) .Values.persistence.enabled (eq .Values.persistence.accessMode "ReadWriteOnce") }}
{{- fail "paperclip: replicaCount must be 1 when persistence uses ReadWriteOnce" }}
{{- end }}
{{- if and .Values.postgres.bundled.enabled .Values.postgres.external.enabled }}
{{- fail "paperclip: postgres.bundled.enabled and postgres.external.enabled are mutually exclusive" }}
{{- end }}
{{- if and .Values.postgres.bundled.enabled (not .Values.existingSecret) }}
{{- fail "paperclip: existingSecret is required when postgres.bundled.enabled is true" }}
{{- end }}
{{- if and .Values.postgres.external.enabled (not .Values.existingSecret) }}
{{- fail "paperclip: existingSecret is required when postgres.external.enabled is true" }}
{{- end }}
{{- end }}
