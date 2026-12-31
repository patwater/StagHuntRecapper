import type { Command } from './command';
import { recordCommand } from './record';
import { approveCommand, discardCommand, reviseCommand } from './review';
import { statusCommand } from './status';
import { stopCommand } from './stop';

export const commands: Command[] = [
  recordCommand, stopCommand, statusCommand, reviseCommand, approveCommand, discardCommand,
];
