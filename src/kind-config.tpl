# Node image pinned by digest on every node. kind v0.33.0 (Dockerfile
# KIND_VERSION) defaults to kindest/node:v1.37.0; unpinned, a kind bump
# would silently jump the cluster five Kubernetes minors past this
# repo's 1.32 line (kubectl v1.32.13 in the Dockerfile, k3s v1.32.13 in
# src/k3d-default.yaml). v1.34.11 is the oldest node image built for
# the kind v0.33.0 release — kind does not guarantee older images with
# a newer binary — so the cluster moves 1.32 -> 1.34, not to 1.37.
# That is still two minors ahead of the pinned kubectl (outside the
# +/-1 skew policy); moving kubectl/the catalog to a newer line is a
# separate decision. Bump this image together with KIND_VERSION,
# taking the digest from the kind release notes.
kind: Cluster
name: vigilant-octo-waffle
apiVersion: kind.x-k8s.io/v1alpha4
nodes:
- role: control-plane
  image: kindest/node:v1.34.11@sha256:44e222ee2132dab25ff87301682f89eb82c7880ea3a1bf543bfe9708fd08d67d
  kubeadmConfigPatches:
  - |
    kind: InitConfiguration
    nodeRegistration:
      kubeletExtraArgs:
        node-labels: "ingress-controller=true"
  labels:
    opensearchrole: controlplane
  extraMounts:
  - hostPath: ${THIS_STORAGE_PATH}/controlplane1
    containerPath: /mnt/xfs_backup/example
- role: worker
  image: kindest/node:v1.34.11@sha256:44e222ee2132dab25ff87301682f89eb82c7880ea3a1bf543bfe9708fd08d67d
  labels:
    tier: frontend
    opensearchrole: worker
  extraPortMappings:
  - containerPort: 80
    hostPort: 80
    protocol: TCP
  - containerPort: 443
    hostPort: 443
    protocol: TCP
  extraMounts:
  - hostPath: ${THIS_STORAGE_PATH}/worker1
    containerPath: /mnt/xfs_backup/example
- role: worker
  image: kindest/node:v1.34.11@sha256:44e222ee2132dab25ff87301682f89eb82c7880ea3a1bf543bfe9708fd08d67d
  labels:
    opensearchrole: worker
  extraMounts:
  - hostPath: ${THIS_STORAGE_PATH}/worker2
    containerPath: /mnt/xfs_backup/example
- role: worker
  image: kindest/node:v1.34.11@sha256:44e222ee2132dab25ff87301682f89eb82c7880ea3a1bf543bfe9708fd08d67d
  labels:
    opensearchrole: worker
  extraMounts:
  - hostPath: ${THIS_STORAGE_PATH}/worker3
    containerPath: /mnt/xfs_backup/example
containerdConfigPatches:
- |-
  [plugins."io.containerd.grpc.v1.cri".registry]
    config_path = "/etc/containerd/certs.d"
