import type { Hook } from '@oclif/core';
import { finishTelemetry } from '../core/telemetry/Telemetry';

const hook: Hook.Finally = async ({ error }) => {
    await finishTelemetry(Number(process.exitCode ?? (error ? 1 : 0)));
};
export default hook;
