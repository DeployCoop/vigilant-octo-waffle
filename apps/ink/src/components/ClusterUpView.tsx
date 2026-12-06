import React, { useState, useEffect } from 'react';
import { Box, Text, useInput } from 'ink';
import { createBringUpEngine, type BringUpProgress } from '@vow/orchestrator';
import { ProgressBar } from './ProgressBar.js';
import { SpinnerWheel } from './SpinnerWheel.js';

interface ClusterUpViewProps {
  onBack: () => void;
  dryRun?: boolean;
}

export const ClusterUpView: React.FC<ClusterUpViewProps> = ({ onBack, dryRun = false }) => {
  const [progress, setProgress] = useState<BringUpProgress | null>(null);
  const [isRunning, setIsRunning] = useState(false);
  const [isDryRun, setIsDryRun] = useState(dryRun);
  // Batch D10 (S4-N-L1): a live bring-up never starts on its own. The
  // view starts idle for live mode and waits for Enter; 'r' arms a
  // live re-run and only a second 'r' confirms it. Dry-run is a
  // simulation, so it still auto-starts on mount.
  const [hasStarted, setHasStarted] = useState(false);
  const [confirmLiveRerun, setConfirmLiveRerun] = useState(false);

  const startBringUp = (modeDryRun: boolean) => {
    setHasStarted(true);
    setConfirmLiveRerun(false);
    setIsRunning(true);
    const engine = createBringUpEngine();

    engine.on('progress', (p: BringUpProgress) => {
      setProgress(p);
      if (p.status === 'completed' || p.status === 'failed') {
        setIsRunning(false);
      }
    });

    engine.execute({ dryRun: modeDryRun }).catch((err) => {
      setIsRunning(false);
      setProgress((prev) => (prev ? { ...prev, status: 'failed', error: err.message } : null));
    });
  };

  useEffect(() => {
    // Dry-run only: a live bring-up must be started explicitly.
    if (isDryRun) {
      startBringUp(true);
    }
  }, []);

  useInput((input, key) => {
    if (input === 'b' || key.escape) {
      onBack();
    } else if (confirmLiveRerun) {
      // Any key other than a second 'r' cancels the armed live re-run.
      if (input === 'r') {
        startBringUp(false);
      } else {
        setConfirmLiveRerun(false);
      }
    } else if (!hasStarted && (input === '\r' || input === '\n')) {
      // First explicit confirmation: start the live bring-up.
      startBringUp(false);
    } else if (input === 'r' && !isRunning && hasStarted) {
      // Arm, don't run: a second 'r' confirms the live re-run.
      setConfirmLiveRerun(true);
    } else if (input === 'd' && !isRunning) {
      setIsDryRun(true);
      startBringUp(true);
    }
  });

  const completedCount = progress
    ? progress.steps.filter((s) => s.status === 'completed').length
    : 0;
  const percent = progress
    ? Math.round((completedCount / Math.max(1, progress.totalSteps)) * 100)
    : 0;

  return (
    <Box flexDirection="column" padding={1} borderStyle="single" borderColor="green">
      <Box justifyContent="space-between" marginBottom={1}>
        <Text bold color="green">
          🚀 Cluster Bring-Up Orchestration {isDryRun ? '(DRY-RUN)' : '(LIVE)'}
        </Text>
        <Text color="gray">
          {!hasStarted && !isDryRun
            ? "Press Enter to start LIVE bring-up | 'd' for dry-run | 'b' to return"
            : confirmLiveRerun
              ? "Press 'r' again to confirm LIVE re-run, any other key cancels"
              : "Press 'b' to return | 'r' to re-run live (asks first) | 'd' for dry-run"}
        </Text>
      </Box>

      {/* Progress Bar with Fractional Blocks & Stopwatch */}
      {progress && (
        <Box marginBottom={1} paddingX={1} flexDirection="column" gap={1}>
          <ProgressBar
            percent={percent}
            width={32}
            color={progress.status === 'failed' ? 'red' : 'green'}
            label="Overall Progress"
          />
        </Box>
      )}

      {progress && (
        <Box flexDirection="column" gap={0}>
          {progress.steps.map((step, idx) => {
            let statusIcon: React.ReactNode = <Text color="gray">⏳</Text>;
            let color: 'gray' | 'green' | 'yellow' | 'red' = 'gray';

            if (step.status === 'completed') {
              statusIcon = <Text color="green">✔</Text>;
              color = 'green';
            } else if (step.status === 'running') {
              statusIcon = <SpinnerWheel type="braille" color="yellow" />;
              color = 'yellow';
            } else if (step.status === 'failed') {
              statusIcon = <Text color="red">✖</Text>;
              color = 'red';
            }

            return (
              <Box key={step.id} justifyContent="space-between">
                <Box flexDirection="row" alignItems="center">
                  <Box marginRight={1}>{statusIcon}</Box>
                  <Text color={color} bold={step.status === 'running'}>
                    [{idx + 1}/{progress.totalSteps}] {step.name.padEnd(44)}
                  </Text>
                  {step.message && (
                    <Text color="gray"> - {step.message}</Text>
                  )}
                </Box>
                {step.durationMs !== undefined && (
                  <Text color="gray">{step.durationMs}ms</Text>
                )}
              </Box>
            );
          })}

          <Box marginTop={1} borderStyle="round" borderColor={progress.status === 'completed' ? 'green' : progress.status === 'failed' ? 'red' : 'yellow'} paddingX={1}>
            <Text bold color={progress.status === 'completed' ? 'green' : progress.status === 'failed' ? 'red' : 'yellow'}>
              Overall Status: {progress.status.toUpperCase()}
              {progress.error ? ` - Error: ${progress.error}` : ''}
            </Text>
          </Box>
        </Box>
      )}
    </Box>
  );
};

