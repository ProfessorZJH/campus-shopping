-- Wave 2 (ADR-026): 移除已被轻量版本补偿状态表替代的 async_outbox_task 与 ai_sync_checkpoint。
DROP TABLE IF EXISTS async_outbox_task;
DROP TABLE IF EXISTS ai_sync_checkpoint;
