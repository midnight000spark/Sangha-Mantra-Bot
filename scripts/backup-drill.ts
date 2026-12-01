import { runNativeBackupDrill } from "./native-backup-drill";

// Legacy package entrypoint delegates to the isolated, populated native proof.
if (import.meta.main) await runNativeBackupDrill();
