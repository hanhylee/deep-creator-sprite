import fs from "node:fs/promises";
import path from "node:path";
import { runProc } from "../media/assembler.ts";

export interface RoutineItem {
  id: string;
  personaId: string;
  name: string;
  schedule: string; // e.g. "0 15 * * *" (daily 8am PT)
  prompt: string;
  enabled: boolean;
  spriteAutomationId?: string;
  lastRunAt?: string;
  lastResult?: string;
  createdAt: string;
}

const DATA_ROOT = path.resolve(
  process.env.DATA_ROOT || path.join(process.cwd(), "data"),
);
const ROUTINES_FILE = path.join(DATA_ROOT, "routines.json");

export async function listRoutines(): Promise<RoutineItem[]> {
  try {
    const raw = await fs.readFile(ROUTINES_FILE, "utf-8");
    return JSON.parse(raw) as RoutineItem[];
  } catch {
    return [];
  }
}

async function saveRoutines(items: RoutineItem[]): Promise<void> {
  await fs.mkdir(DATA_ROOT, { recursive: true });
  await fs.writeFile(ROUTINES_FILE, JSON.stringify(items, null, 2) + "\n", "utf-8");
}

export async function createRoutine(params: {
  personaId: string;
  name: string;
  schedule: string;
  prompt: string;
}): Promise<RoutineItem> {
  const items = await listRoutines();
  const id = `rtn_${Date.now().toString(36)}`;
  const item: RoutineItem = {
    id,
    personaId: params.personaId,
    name: params.name,
    schedule: params.schedule,
    prompt: params.prompt,
    enabled: true,
    createdAt: new Date().toISOString(),
  };

  // Best-effort registration with Fly Sprite native automations when running on a Sprite
  try {
    const cmd = `/opt/s2-default/bin/bun run /home/sprite/app/src/cli.ts pitch --persona ${params.personaId}`;
    const res = await runProc("sprite-env", [
      "automation",
      "create",
      id,
      "--schedule",
      params.schedule,
      "--cmd",
      cmd,
    ]);
    if (res.code === 0) {
      item.spriteAutomationId = id;
    }
  } catch {
    // Graceful local persistence even if sprite-env automation flags vary
  }

  items.unshift(item);
  await saveRoutines(items);
  return item;
}

export async function toggleRoutine(
  id: string,
  enabled: boolean,
): Promise<RoutineItem | null> {
  const items = await listRoutines();
  const found = items.find((r) => r.id === id);
  if (!found) return null;
  found.enabled = enabled;
  await saveRoutines(items);
  return found;
}

export async function deleteRoutine(id: string): Promise<boolean> {
  const items = await listRoutines();
  const next = items.filter((r) => r.id !== id);
  if (next.length === items.length) return false;
  await saveRoutines(next);
  return true;
}
