# Generated Phase 06 Summary (computed from raw JSON)

## A/B/C Replay Summary (warmup=5, formal=30 rotated rounds, allEquivalent=true)

| trace | variant | n | compileTotal P50/P95/SD | reparsedChars | wireBytes | patchOps | firstInteractive P50 |
|---|---|---:|---|---:|---:|---:|---:|
| rec-budget-1000 | A_batch_once | 30 | 0.96/2.386/0.397ms | 700 | 3314 | 13 | 2.808ms |
| rec-budget-1000 | B_stream_full_recompile | 30 | 5.8/8.468/1.139ms | 4348 | 28032 | 84 | 8.336ms |
| rec-budget-1000 | C_stream_incremental_patch | 30 | 3.877/5.836/0.729ms | 2490 | 17450 | 16 | 6.55ms |
| rec-laptop-weights | A_batch_once | 30 | 0.944/5.975/1.346ms | 1142 | 3659 | 9 | 2.807ms |
| rec-laptop-weights | B_stream_full_recompile | 30 | 6.697/48.971/14.447ms | 9818 | 37964 | 71 | 7.335ms |
| rec-laptop-weights | C_stream_incremental_patch | 30 | 3.054/19.859/4.907ms | 5108 | 11928 | 16 | 3.767ms |
| rec-dual-calc-chart | A_batch_once | 30 | 4.16/8.933/1.838ms | 848 | 3484 | 11 | 12.22ms |
| rec-dual-calc-chart | B_stream_full_recompile | 30 | 32.186/40.023/4.905ms | 6416 | 36914 | 94 | 28.892ms |
| rec-dual-calc-chart | C_stream_incremental_patch | 30 | 22.328/29.769/3.435ms | 3830 | 20972 | 31 | 21.999ms |
| rec-long-mixed | A_batch_once | 30 | 3.222/3.845/0.389ms | 6131 | 20003 | 8 | 13.242ms |
| rec-long-mixed | B_stream_full_recompile | 30 | 189.6/198.559/12.295ms | 243411 | 853233 | 512 | 14.155ms |
| rec-long-mixed | C_stream_incremental_patch | 30 | 70.84/77.254/5.571ms | 229085 | 761590 | 155 | 13.135ms |

## Live Eval Artifact Summary (Dynamic)

- v1: 40/54 PASS, cost=$0.1134, model=deepseek-chat
- v2: 49/54 PASS, cost=$0.1158, model=deepseek-chat

## Browser A/B/C Breakdown (warmup=5, formal=30)

| variant | n | sandboxExec P50/P95/SD | workerComm P50/P95/SD | reconcile P50 | domUpdate P50 | clickToDOM P50/P95/CI95 |
|---|---:|---|---|---:|---:|---|
| A_batch_coalesce | 30 | 4.2/5.1/0.485 | 2.2/3.4/0.536 | 0.1 | 0.4 | 48.412/67.184/[47.584,54.692] |
| B_stream_eager_flush | 30 | 3.4/4.6/0.616 | 2.2/3.5/0.533 | 0.1 | 0.5 | 48.954/84.453/[47.911,58.674] |
| C_stream_incremental_patch | 30 | 3.7/4.4/0.601 | 2/2.4/0.444 | 0.1 | 0.4 | 48.727/59.165/[46.755,52.091] |

## Active Security Probe Suite

- Executed: 10, Passed: 10 (100.0%)

## Frozen Live Browser Eval (14691bf7, deepseek-chat)

- dev: PASS=22, FAIL=7, NEEDS_REVIEW=5, tokens=103254, cost=$0.070715
- held_out_v2: PASS=16, FAIL=4, NEEDS_REVIEW=4, tokens=73097, cost=$0.048151
