// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Portable Artifact contributors
//
// The error a failed operation returns (specification: "Operations", Errors).

/** The codes the specification defines. */
export type ErrorCode = 'not_found' | 'forbidden' | 'conflict' | 'invalid_edit' | 'too_large' | 'unsupported' | 'invalid_request';

export class Fail extends Error {
  readonly code: ErrorCode;
  readonly extra: Record<string, unknown>;

  constructor(code: ErrorCode, message: string, extra: Record<string, unknown> = {}) {
    super(message);
    this.name = 'Fail';
    this.code = code;
    this.extra = extra;
  }

  /** The body the specification gives for a failed call. */
  toJSON(): { error: Record<string, unknown> } {
    return { error: { code: this.code, message: this.message, ...this.extra } };
  }
}
