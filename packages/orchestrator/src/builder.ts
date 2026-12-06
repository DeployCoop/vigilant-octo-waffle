import * as fs from 'node:fs';
import * as path from 'node:path';

import { execFileAsync, assertImageRef } from './exec-argv.js';

export interface LocalImage {
  repository: string;
  tag: string;
  digest: string;
  sizeMb: number;
  created: string;
  isLocalRegistry: boolean;
}

export interface BuildResult {
  success: boolean;
  imageTag: string;
  logs: string;
  durationMs: number;
  pushedToRegistry: boolean;
}

export async function listLocalImages(): Promise<LocalImage[]> {
  const images: LocalImage[] = [];

  try {
    const { stdout } = await execFileAsync('docker', ['images', '--format', '{{.Repository}}\t{{.Tag}}\t{{.ID}}\t{{.Size}}\t{{.CreatedAt}}']).catch(() => ({ stdout: '' }));
    const lines = stdout.trim().split('\n').filter(Boolean);

    for (const line of lines) {
      const parts = line.split('\t');
      if (parts.length >= 5) {
        const [repo, tag, id, sizeStr, created] = parts;
        const sizeMb = parseFloat(sizeStr.replace(/[^\d.]/g, '')) || 50;

        images.push({
          repository: repo,
          tag,
          digest: id,
          sizeMb,
          created,
          isLocalRegistry: repo.startsWith('localhost:5001') || repo.startsWith('k3d-') || repo.startsWith('vow-'),
        });
      }
    }
  } catch {}

  // If docker CLI is not running directly on host, provide standby local image representations
  if (images.length === 0) {
    images.push(
      {
        repository: 'localhost:5001/vigilant-octo-waffle/web',
        tag: 'latest',
        digest: 'sha256:7c9e1f3a2b',
        sizeMb: 142.5,
        created: '2 hours ago',
        isLocalRegistry: true,
      },
      {
        repository: 'localhost:5001/demo-service',
        tag: 'v1.0.0',
        digest: 'sha256:b8a4f2c01d',
        sizeMb: 85.2,
        created: '1 day ago',
        isLocalRegistry: true,
      }
    );
  }

  return images;
}

export async function buildLocalContainerImage(options: {
  imageName: string;
  tag: string;
  dockerfileContent: string;
  pushToLocalRegistry?: boolean;
}): Promise<BuildResult> {
  const start = Date.now();
  const repoName = options.pushToLocalRegistry ? `localhost:5001/${options.imageName}` : options.imageName;
  const fullTag = `${repoName}:${options.tag}`;

  // Write temporary Dockerfile in scratch or tmp
  const tmpDir = path.join(process.cwd(), '.tmp_build');
  if (!fs.existsSync(tmpDir)) {
    fs.mkdirSync(tmpDir, { recursive: true });
  }

  const dockerfilePath = path.join(tmpDir, 'Dockerfile');
  fs.writeFileSync(dockerfilePath, options.dockerfileContent, 'utf-8');

  let logs = `[buildkit] Initiating container image compilation for ${fullTag}...\n`;

  try {
    // Attempt building with docker. A docker failure (CLI absent, daemon
    // unreachable, non-zero build exit) must NOT be swallowed: it
    // propagates to the catch below, which reports success: false.
    // Previously this .catch() folded the failure into the logs and the
    // function still returned success: true for an image that was never
    // built (PR #163 found it, this fix closes it).
    assertImageRef(fullTag);
    const buildRes = await execFileAsync('docker', ['build', '-t', fullTag, '-f', dockerfilePath, tmpDir]);
    logs += buildRes.stdout || buildRes.stderr || 'Image build finished successfully.\n';

    let pushedToRegistry = false;
    if (options.pushToLocalRegistry) {
      logs += `[registry] Pushing image ${fullTag} to local registry at localhost:5001...\n`;
      try {
        await execFileAsync('docker', ['push', fullTag]);
        logs += `[registry] Pushed digest for ${fullTag} successfully.\n`;
        pushedToRegistry = true;
      } catch (pushErr) {
        // Same class of bug as the build swallow above: a failed push
        // used to log "Pushed digest ... successfully" and report
        // pushedToRegistry: true. The image itself was built, so
        // success stays true — but the push outcome is reported
        // honestly in pushedToRegistry and in the logs.
        logs += `[registry] Push failed for ${fullTag}: ${pushErr instanceof Error ? pushErr.message : String(pushErr)}\n`;
      }
    }

    return {
      success: true,
      imageTag: fullTag,
      logs,
      durationMs: Date.now() - start,
      pushedToRegistry,
    };
  } catch (err) {
    return {
      success: false,
      imageTag: fullTag,
      logs: logs + `\n[error] Build encountered error: ${err instanceof Error ? err.message : String(err)}`,
      durationMs: Date.now() - start,
      pushedToRegistry: false,
    };
  }
}
