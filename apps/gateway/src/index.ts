import { createApp } from "./app";
import { handleDeliveryBatch } from "./delivery/consumer";
import { handleDlqBatch, isDlqQueue } from "./delivery/dlq";
import { createDeps, type DeliveryMessage } from "./deps";
import type { AppEnv } from "./env";
import { runScheduled } from "./jobs/scheduled";

export { DestinationLimiter } from "./delivery/limiter";
export { ArchiveWorkflow } from "./jobs/archive/workflow";
export { BackupWorkflow } from "./jobs/backup/workflow";

const app = createApp();

export default {
	fetch: app.fetch,
	async queue(batch, env, ctx) {
		const deps = createDeps(env, ctx);
		await (isDlqQueue(batch.queue)
			? handleDlqBatch(batch, deps)
			: handleDeliveryBatch(batch, deps));
	},
	async scheduled(controller, env, ctx) {
		await runScheduled(controller.cron, createDeps(env, ctx));
	},
} satisfies ExportedHandler<AppEnv, DeliveryMessage>;
