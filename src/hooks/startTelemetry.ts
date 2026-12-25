import type { Hook } from '@oclif/core';
import { startTelemetry } from '../core/telemetry/Telemetry';

const hook: Hook.Prerun = async ({ Command, config }) => {
    startTelemetry(Command.id, config.version);
};
export default hook;
