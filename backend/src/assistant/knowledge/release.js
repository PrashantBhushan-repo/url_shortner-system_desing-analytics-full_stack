import { autoSyncKnowledge } from './autoSync.js';

/**
 * Runs one knowledge release and maps the outcome to a process exit code.
 *   current / activated -> 0
 *   rejected (quality gate failed; previous release untouched) -> 2
 *   any unexpected error -> 1 (never leaks the error text: it can contain URLs or keys)
 */
export async function runKnowledgeRelease({ sync = autoSyncKnowledge, ...options }) {
  try {
    const result = await sync(options);
    return { result, exitCode: result.status === 'rejected' ? 2 : 0 };
  } catch {
    return { result: null, exitCode: 1 };
  }
}
