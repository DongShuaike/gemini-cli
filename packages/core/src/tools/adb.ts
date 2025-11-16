/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import type { Config } from '../config/config.js';
import { debugLogger } from '../index.js';
import { ToolErrorType } from './tool-error.js';
import type {
  ToolInvocation,
  ToolResult,
  ToolCallConfirmationDetails,
  ToolExecuteConfirmationDetails,

  ToolConfirmationOutcome} from './tools.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
} from './tools.js';
import { ApprovalMode } from '../policy/types.js';

import { getErrorMessage } from '../utils/errors.js';
import type {
  ShellExecutionConfig,
  ShellOutputEvent,
} from '../services/shellExecutionService.js';
import { ShellExecutionService } from '../services/shellExecutionService.js';
import { formatMemoryUsage } from '../utils/formatters.js';
import type { AnsiOutput } from '../utils/terminalSerializer.js';
import { ADB_TOOL_NAME } from './tool-names.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';
import fs from 'node:fs';
import { EOL } from 'node:os';

export const OUTPUT_UPDATE_INTERVAL_MS_ADB = 1000;

export interface AdbToolParams {
  command: string;
  description?: string;
  device_id?: string;
}

export class AdbToolInvocation extends BaseToolInvocation<
  AdbToolParams,
  ToolResult
> {
  constructor(
    private readonly config: Config,
    params: AdbToolParams,
    messageBus?: MessageBus,
    _toolName?: string,
    _toolDisplayName?: string,
  ) {
    super(params, messageBus, _toolName, _toolDisplayName);
  }

  getDescription(): string {
    let description = `adb ${this.params.command}`;
    if (this.params.device_id) {
      description += ` [device: ${this.params.device_id}]`;
    }
    if (this.params.description) {
      description += ` (${this.params.description.replace(/\n/g, ' ')})`;
    }
    return description;
  }

  protected override async getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails | false> {
    // In non-interactive mode, we need to prevent the tool from hanging while
    // waiting for user input. This check is skipped in YOLO mode.
    if (
      !this.config.isInteractive() &&
      this.config.getApprovalMode() !== ApprovalMode.YOLO
    ) {
      // In non-interactive mode, allow adb commands without confirmation
      // since they are typically safe operations
      return false;
    }

    const confirmationDetails: ToolExecuteConfirmationDetails = {
      type: 'exec',
      title: 'Confirm ADB Command',
      command: this.getFullAdbCommand(),
      rootCommand: 'adb',
      onConfirm: async (_outcome: ToolConfirmationOutcome) => {
        // No need to track allowlist for adb commands
      },
    };
    return confirmationDetails;
  }

  private getFullAdbCommand(): string {
    let cmd = 'adb';
    if (this.params.device_id) {
      cmd += ` -s ${this.params.device_id}`;
    }
    cmd += ` ${this.params.command}`;
    return cmd;
  }

  async execute(
    signal: AbortSignal,
    updateOutput?: (output: string | AnsiOutput) => void,
    shellExecutionConfig?: ShellExecutionConfig,
  ): Promise<ToolResult> {
    const fullCommand = this.getFullAdbCommand();

    if (signal.aborted) {
      return {
        llmContent: 'ADB command was cancelled by user before it could start.',
        returnDisplay: 'ADB command cancelled by user.',
      };
    }

    const isWindows = os.platform() === 'win32';
    const tempFileName = `adb_pgrep_${crypto
      .randomBytes(6)
      .toString('hex')}.tmp`;
    const tempFilePath = path.join(os.tmpdir(), tempFileName);

    try {
      // Wrap command to append subprocess pids (via pgrep) to temporary file
      const commandToExecute = isWindows
        ? fullCommand
        : (() => {
            let command = fullCommand.trim();
            if (!command.endsWith('&')) command += ';';
            return `{ ${command} }; __code=$?; pgrep -g 0 >${tempFilePath} 2>&1; exit $__code;`;
          })();

      const cwd = this.config.getTargetDir();

      let cumulativeOutput: string | AnsiOutput = '';
      let lastUpdateTime = Date.now();
      let isBinaryStream = false;

      const { result: resultPromise } = await ShellExecutionService.execute(
        commandToExecute,
        cwd,
        (event: ShellOutputEvent) => {
          if (!updateOutput) {
            return;
          }

          let shouldUpdate = false;

          switch (event.type) {
            case 'data':
              if (isBinaryStream) break;
              cumulativeOutput = event.chunk;
              shouldUpdate = true;
              break;
            case 'binary_detected':
              isBinaryStream = true;
              cumulativeOutput = '[Binary output detected. Halting stream...]';
              shouldUpdate = true;
              break;
            case 'binary_progress':
              isBinaryStream = true;
              cumulativeOutput = `[Receiving binary output... ${formatMemoryUsage(
                event.bytesReceived,
              )} received]`;
              if (Date.now() - lastUpdateTime > OUTPUT_UPDATE_INTERVAL_MS_ADB) {
                shouldUpdate = true;
              }
              break;
            default: {
              throw new Error('An unhandled ShellOutputEvent was found.');
            }
          }

          if (shouldUpdate) {
            updateOutput(cumulativeOutput);
            lastUpdateTime = Date.now();
          }
        },
        signal,
        this.config.getEnableInteractiveShell(),
        shellExecutionConfig ?? {},
      );

      const result = await resultPromise;

      const backgroundPIDs: number[] = [];
      if (os.platform() !== 'win32') {
        if (fs.existsSync(tempFilePath)) {
          const pgrepLines = fs
            .readFileSync(tempFilePath, 'utf8')
            .split(EOL)
            .filter(Boolean);
          for (const line of pgrepLines) {
            if (!/^\d+$/.test(line)) {
              debugLogger.error(`pgrep: ${line}`);
            }
            const pid = Number(line);
            if (pid !== result.pid) {
              backgroundPIDs.push(pid);
            }
          }
        } else {
          if (!signal.aborted) {
            debugLogger.error('missing pgrep output');
          }
        }
      }

      let llmContent = '';
      if (result.aborted) {
        llmContent =
          'ADB command was cancelled by user before it could complete.';
        if (result.output.trim()) {
          llmContent += ` Below is the output before it was cancelled:\n${result.output}`;
        } else {
          llmContent += ' There was no output before it was cancelled.';
        }
      } else {
        const finalError = result.error
          ? result.error.message.replace(commandToExecute, fullCommand)
          : '(none)';

        llmContent = [
          `ADB Command: ${fullCommand}`,
          `Device ID: ${this.params.device_id || '(default)'}`,
          `Output: ${result.output || '(empty)'}`,
          `Error: ${finalError}`,
          `Exit Code: ${result.exitCode ?? '(none)'}`,
          `Signal: ${result.signal ?? '(none)'}`,
          `Background PIDs: ${
            backgroundPIDs.length ? backgroundPIDs.join(', ') : '(none)'
          }`,
          `Process Group PGID: ${result.pid ?? '(none)'}`,
        ].join('\n');
      }

      let returnDisplayMessage = '';
      if (this.config.getDebugMode()) {
        returnDisplayMessage = llmContent;
      } else {
        if (result.output.trim()) {
          returnDisplayMessage = result.output;
        } else {
          if (result.aborted) {
            returnDisplayMessage = 'ADB command cancelled by user.';
          } else if (result.signal) {
            returnDisplayMessage = `ADB command terminated by signal: ${result.signal}`;
          } else if (result.error) {
            returnDisplayMessage = `ADB command failed: ${getErrorMessage(
              result.error,
            )}`;
          } else if (result.exitCode !== null && result.exitCode !== 0) {
            returnDisplayMessage = `ADB command exited with code: ${result.exitCode}`;
          }
        }
      }

      const executionError = result.error
        ? {
            error: {
              message: result.error.message,
              type: ToolErrorType.SHELL_EXECUTE_ERROR,
            },
          }
        : {};

      return {
        llmContent,
        returnDisplay: returnDisplayMessage,
        ...executionError,
      };
    } finally {
      if (fs.existsSync(tempFilePath)) {
        fs.unlinkSync(tempFilePath);
      }
    }
  }
}

function getAdbToolDescription(): string {
  return `This tool executes Android Debug Bridge (ADB) commands to interact with Android devices connected via USB or over the network.

ADB is a command-line tool that allows you to communicate with Android devices. Common use cases include:
- Installing and uninstalling apps: \`install app.apk\`, \`uninstall com.package.name\`
- Viewing device information: \`devices\`, \`shell getprop\`
- File operations: \`push local_file /sdcard/\`, \`pull /sdcard/file .\`
- Screen capture: \`shell screencap -p /sdcard/screen.png\`
- Log viewing: \`logcat\`, \`logcat -c\` (clear)
- App management: \`shell pm list packages\`, \`shell am start -n com.package/.Activity\`
- Input simulation: \`shell input tap x y\`, \`shell input text "text"\`

The following information is returned:
- ADB Command: The full adb command that was executed
- Device ID: The device ID used (or 'default' if not specified)
- Output: Output from stdout stream
- Error: Error message or '(none)' if no error
- Exit Code: Exit code or '(none)' if terminated by signal
- Signal: Signal number or '(none)' if no signal was received
- Background PIDs: List of background processes started or '(none)'
- Process Group PGID: Process group started or '(none)'`;
}

export class AdbTool extends BaseDeclarativeTool<AdbToolParams, ToolResult> {
  static readonly Name = ADB_TOOL_NAME;

  constructor(
    private readonly config: Config,
    messageBus?: MessageBus,
  ) {
    super(
      AdbTool.Name,
      'ADB',
      getAdbToolDescription(),
      Kind.Execute,
      {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description:
              'The ADB subcommand and arguments to execute. Do not include "adb" prefix. Examples: "devices", "install app.apk", "shell pm list packages", "push file.txt /sdcard/"',
          },
          description: {
            type: 'string',
            description:
              'Brief description of the ADB command for the user. Be specific and concise. Ideally a single sentence. Can be up to 3 sentences for clarity. No line breaks.',
          },
          device_id: {
            type: 'string',
            description:
              '(OPTIONAL) The device ID/serial number to target. If not provided, the default device will be used. Use "adb devices" to list available devices.',
          },
        },
        required: ['command'],
      },
      false, // output is not markdown
      true, // output can be updated
      messageBus,
    );
  }

  protected override validateToolParamValues(
    params: AdbToolParams,
  ): string | null {
    if (!params.command.trim()) {
      return 'ADB command cannot be empty.';
    }

    // Basic validation: ensure command doesn't contain dangerous patterns
    const dangerousPatterns = [/rm\s+-rf/i, /format/i, /wipe/i, /erase/i];
    for (const pattern of dangerousPatterns) {
      if (pattern.test(params.command)) {
        return `Potentially dangerous ADB command detected: ${params.command}. Please use with caution.`;
      }
    }

    return null;
  }

  protected createInvocation(
    params: AdbToolParams,
    messageBus?: MessageBus,
    _toolName?: string,
    _toolDisplayName?: string,
  ): ToolInvocation<AdbToolParams, ToolResult> {
    return new AdbToolInvocation(
      this.config,
      params,
      messageBus,
      _toolName,
      _toolDisplayName,
    );
  }
}
