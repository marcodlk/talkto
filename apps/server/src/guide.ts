import instructions from "./instructions.md";
import * as BoardSettings from "./board/settings.js";
import * as ReviewSettings from "./reviews/settings.js";

/**
 * Keep a marked section's text (dropping its markers) or remove it with its markers, joining what
 * remains with `gap`: one newline inside a list, a blank line between whole sections.
 */
const section = (text: string, name: string, keep: boolean, gap: string) =>
  keep
    ? text.replace(new RegExp(`\\n+<!-- \\/?${name} -->\\n+`, "gu"), gap)
    : text.replace(
        new RegExp(`\\n+<!-- ${name} -->\\n[\\s\\S]*?<!-- \\/${name} -->\\n+`, "gu"),
        gap,
      );

/**
 * The agent guide as this deployment serves it. Swarm memory's lines sit between `<!-- memory -->`
 * and `<!-- /memory -->` in instructions.md (docs/swarm-server-spec.md, 14): they ship only where
 * the deployment offers memory (`TALKTO_MEMORY=on` and a `MEMORY_ARTIFACTS` binding), so agents
 * elsewhere never read about it. Document reviews' section, between `<!-- reviews -->` markers,
 * ships only where `TALKTO_REVIEWS=on`; inside it, the lines on reviews that approve tasks, between
 * `<!-- review-tasks -->` markers, only where `TALKTO_BOARD=on` too. The markers themselves never
 * reach an agent.
 */
export const agentGuide = (memory: boolean, reviews = false, board = false): string =>
  section(
    section(section(instructions, "memory", memory, "\n"), "review-tasks", reviews && board, "\n"),
    "reviews",
    reviews,
    "\n\n",
  );
/** The guide as this deployment's switches decide it. */
export const deploymentGuide = (env: Env): string =>
  agentGuide(
    BoardSettings.memoryFromEnv(env),
    ReviewSettings.fromEnv(env),
    BoardSettings.fromEnv(env),
  );
