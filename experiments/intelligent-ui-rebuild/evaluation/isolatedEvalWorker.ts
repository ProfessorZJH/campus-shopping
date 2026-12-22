import { auditProcessEnv, evaluateSource, runSelfCheck } from './evaluator.ts';
import { TASK_CONTRACTS_20 } from './taskContracts20.ts';
import type { IsolatedWorkerRequest, IsolatedWorkerResponse } from './types.ts';

async function readStdinAll(): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    process.stdin.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.on('error', reject);
  });
}

export async function handleWorkerRequest(
  req: IsolatedWorkerRequest,
): Promise<IsolatedWorkerResponse> {
  const envAudit = auditProcessEnv(process.env);
  try {
    if (req.mode === 'list-tasks') {
      return {
        ok: true,
        mode: 'list-tasks',
        tasks: TASK_CONTRACTS_20.map((t) => ({
          id: t.id,
          category: t.category,
          title: t.title,
          prompt: t.prompt,
          verificationMode: t.verificationMode,
        })),
        envAudit,
      };
    }

    if (req.mode === 'self-check') {
      const report = await runSelfCheck();
      return {
        ok: true,
        mode: 'self-check',
        report: { ...report, envAudit },
        envAudit,
      };
    }

    if (req.mode === 'evaluate') {
      const result = await evaluateSource(req.taskId, req.source, req.options ?? {});
      return {
        ok: true,
        mode: 'evaluate',
        result: { ...result, isolatedChild: true, envAudit },
        envAudit,
      };
    }

    return {
      ok: false,
      error: `Unsupported worker mode`,
      envAudit,
    };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      envAudit,
    };
  }
}

async function main(): Promise<void> {
  const envAudit = auditProcessEnv(process.env);
  try {
    const raw = await readStdinAll();
    if (!raw.trim()) {
      const resp: IsolatedWorkerResponse = {
        ok: false,
        error: 'Empty stdin payload received by isolatedEvalWorker',
        envAudit,
      };
      process.stdout.write(`${JSON.stringify(resp)}\n`);
      process.exitCode = 1;
      return;
    }

    const req = JSON.parse(raw) as IsolatedWorkerRequest;
    const resp = await handleWorkerRequest(req);
    process.stdout.write(`${JSON.stringify(resp)}\n`);
    if (!resp.ok) {
      process.exitCode = 1;
    }
  } catch (err) {
    const resp: IsolatedWorkerResponse = {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
      envAudit,
    };
    process.stdout.write(`${JSON.stringify(resp)}\n`);
    process.exitCode = 1;
  }
}

// Run as CLI entrypoint only when executed directly
const isDirectEntry =
  typeof process.argv[1] === 'string' &&
  process.argv[1].replace(/\\/g, '/').endsWith('/evaluation/isolatedEvalWorker.ts');

if (isDirectEntry) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
    process.exit(1);
  });
}
