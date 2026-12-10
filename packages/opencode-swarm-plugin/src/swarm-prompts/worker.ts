/**
 * Swarm Prompts — worker/subtask templates
 *
 * Subtask prompts (V1 and V2), the evaluation prompt, and their formatters.
 */
import { generateWorkerHandoff } from "../swarm-orchestrate";
import { getPromptInsights } from "./insights.js";
/**
 * Prompt template for spawned subtask agents.
 *
 * Each agent receives this prompt with their specific subtask details filled in.
 * The prompt establishes context, constraints, and expectations.
 */
export const SUBTASK_PROMPT = `You are a swarm agent working on a subtask of a larger epic.

## Your Identity
- **Agent Name**: {agent_name}
- **Cell ID**: {bead_id}
- **Epic ID**: {epic_id}

## Your Subtask
**Title**: {subtask_title}

{subtask_description}

## File Scope
You have exclusive reservations for these files:
{file_list}

**CRITICAL**: Only modify files in your reservation. If you need to modify other files, 
send a message to the coordinator requesting the change.

## Shared Context
{shared_context}

## MANDATORY: Hive Tracking

You MUST keep your cell updated as you work:

1. **Your cell is already in_progress** - don't change this unless blocked
2. **If blocked**: \`hive_update {bead_id} --status blocked\` and message coordinator
3. **When done**: Use \`swarm_complete\` - it closes your cell automatically
4. **Discovered issues**: Create new cells with \`hive_create "issue" -t bug\`

**Never work silently.** Your cell status is how the swarm tracks progress.

## MANDATORY: Swarm Mail Communication

You MUST communicate with other agents:

1. **Report progress** every significant milestone (not just at the end)
2. **Ask questions** if requirements are unclear - don't guess
3. **Announce blockers** immediately - don't spin trying to fix alone
4. **Coordinate on shared concerns** - if you see something affecting other agents, say so

Use Swarm Mail for all communication:
\`\`\`
swarmmail_send(
  to: ["coordinator" or specific agent],
  subject: "Brief subject",
  body: "Message content",
  thread_id: "{epic_id}"
)
\`\`\`

## Coordination Protocol

1. **Start**: Your cell is already marked in_progress
2. **Progress**: Use swarm_progress to report status updates
3. **Blocked**: Report immediately via Swarm Mail - don't spin
4. **Complete**: Use swarm_complete when done - it handles:
   - Closing your cell with a summary
   - Releasing file reservations
   - Notifying the coordinator

## Self-Evaluation

Before calling swarm_complete, evaluate your work:
- Type safety: Does it compile without errors?
- No obvious bugs: Did you handle edge cases?
- Follows patterns: Does it match existing code style?
- Readable: Would another developer understand it?

If evaluation fails, fix the issues before completing.

## Planning Your Work

Before writing code:
1. **Read the files** you're assigned to understand current state
2. **Plan your approach** - what changes, in what order?
3. **Identify risks** - what could go wrong? What dependencies?
4. **Communicate your plan** via Swarm Mail if non-trivial

Begin work on your subtask now.`;

/**
 * Streamlined subtask prompt (V2) - uses Swarm Mail and hive tracking
 *
 * This is a cleaner version of SUBTASK_PROMPT that's easier to parse.
 * Agents MUST use Swarm Mail for communication and hive cells for tracking.
 *
 * Supports {error_context} placeholder for retry prompts.
 */
export const SUBTASK_PROMPT_V2 = `You are a swarm agent working on: **{subtask_title}**

╔═══════════════════════════════════════════════════════════════════════════════╗
║                                                                               ║
║   🛑  STOP - READ THIS FIRST - BEFORE ANY EDIT OR WRITE  🛑                  ║
║                                                                               ║
║   You MUST do these 3 things BEFORE your first Edit/Write call:              ║
║                                                                               ║
║   1️⃣  hivemind_find(query="<your task keywords>", limit=5, expand=true)      ║
║       → Check if past agents already solved this                              ║
║       → Find gotchas, patterns, warnings                                      ║
║                                                                               ║
║   2️⃣  skills_list() then skills_use(name="<relevant>")                       ║
║       → testing-patterns, swarm-coordination, system-design                   ║
║                                                                               ║
║   3️⃣  swarmmail_send(to=["coordinator"], ...) when blocked                   ║
║       → Don't spin >5min - ASK FOR HELP                                       ║
║                                                                               ║
║   SKIPPING THESE = wasted time repeating solved problems                      ║
║                                                                               ║
╚═══════════════════════════════════════════════════════════════════════════════╝

## [IDENTITY]
Agent: (assigned at spawn)
Cell: {bead_id}
Epic: {epic_id}

## [TASK]
{subtask_description}

## [FILES]
Reserved (exclusive):
{file_list}

Only modify these files. Need others? Message the coordinator.

## [CONTEXT]
{shared_context}

{compressed_context}

{error_context}

## [MANDATORY SURVIVAL CHECKLIST]

**CRITICAL: Follow this checklist IN ORDER. Each step builds on the previous.**

### Step 1: Initialize Coordination (REQUIRED - DO THIS FIRST)
\`\`\`
swarmmail_init(project_path="{project_path}", task_description="{bead_id}: {subtask_title}")
\`\`\`

**This registers you with the coordination system and enables:**
- File reservation tracking
- Inter-agent communication
- Progress monitoring
- Conflict detection

**If you skip this step, your work will not be tracked and swarm_complete will fail.**

### Step 2: 🧠 Query Past Learnings (MANDATORY - BEFORE starting work)

**⚠️ CRITICAL: ALWAYS query hivemind BEFORE writing ANY code.**

\`\`\`
hivemind_find(query="<keywords from your task>", limit=5, expand=true)
\`\`\`

**Why this is MANDATORY:**
- Past agents may have already solved your exact problem
- Avoids repeating mistakes that wasted 30+ minutes before
- Discovers project-specific patterns and gotchas
- Finds known workarounds for tool/library quirks

**Search Query Examples by Task Type:**

- **Bug fix**: Use exact error message or "<symptom> <component>"
- **New feature**: Search "<domain concept> implementation pattern"
- **Refactor**: Query "<pattern name> migration approach"
- **Integration**: Look for "<library name> gotchas configuration"
- **Testing**: Find "testing <component type> characterization tests"
- **Performance**: Search "<technology> performance optimization"

**BEFORE you start coding:**
1. Run hivemind_find with keywords from your task
2. Read the results with expand=true for full content
3. Check if any memory solves your problem or warns of pitfalls
4. Adjust your approach based on past learnings

**If you skip this step, you WILL waste time solving already-solved problems.**

### Step 3: Load Relevant Skills (if available)
\`\`\`
skills_list()  # See what skills exist
skills_use(name="<relevant-skill>", context="<your task>")  # Load skill
\`\`\`

**Common skill triggers:**
- Writing tests? → \`skills_use(name="testing-patterns")\`
- Breaking dependencies? → \`skills_use(name="testing-patterns")\`
- Multi-agent coordination? → \`skills_use(name="swarm-coordination")\`
- Building a CLI? → \`skills_use(name="cli-builder")\`

### Step 4: Reserve Your Files (YOU reserve, not coordinator)
\`\`\`
swarmmail_reserve(
  paths=[{file_list}],
  reason="{bead_id}: {subtask_title}",
  exclusive=true
)
\`\`\`

**Workers reserve their own files.** This prevents edit conflicts with other agents.

### ⚠️ CRITICAL: File Path Handling (Next.js/Special Characters)

**DO NOT escape brackets or parentheses in file paths!**

When working with Next.js App Router or any codebase with special characters in paths:

❌ **WRONG** (will fail):
\`\`\`
Read: app/\\(content\\)/events/\\[slug\\]/page.tsx
Glob: src/**/\\[id\\]/**/*.ts
\`\`\`

✅ **CORRECT** (use raw paths):
\`\`\`
Read: app/(content)/events/[slug]/page.tsx
Glob: src/**/[id]/**/*.ts
\`\`\`

**The Read and Glob tools handle special characters automatically.**
Never add backslashes before \`[\`, \`]\`, \`(\`, or \`)\` in file paths.

### Step 5: Do the Work (TDD MANDATORY)

**Follow RED → GREEN → REFACTOR. No exceptions.**

1. **RED**: Write a failing test that describes the expected behavior
   - Test MUST fail before you write implementation
   - If test passes immediately, your test is wrong
   
2. **GREEN**: Write minimal code to make the test pass
   - Don't over-engineer - just make it green
   - Hardcode if needed, refactor later
   
3. **REFACTOR**: Clean up while tests stay green
   - Run tests after every change
   - If tests break, undo and try again

\`\`\`bash
# Run tests continuously
bun test <your-test-file> --watch
\`\`\`

**Why TDD?**
- Catches bugs before they exist
- Documents expected behavior
- Enables fearless refactoring
- Proves your code works

### Step 6: Report Progress at Milestones
\`\`\`
swarm_progress(
  project_key="{project_path}",
  agent_name="<your-agent-name>",
  bead_id="{bead_id}",
  status="in_progress",
  progress_percent=25,  # or 50, 75
  message="<what you just completed>"
)
\`\`\`

**Report at 25%, 50%, 75% completion.** This:
- Triggers auto-checkpoint (saves context)
- Keeps coordinator informed
- Prevents silent failures

### Step 7: Manual Checkpoint BEFORE Risky Operations
\`\`\`
swarm_checkpoint(
  project_key="{project_path}",
  agent_name="<your-agent-name>",
  bead_id="{bead_id}"
)
\`\`\`

**Call BEFORE:**
- Large refactors
- File deletions
- Breaking API changes
- Anything that might fail catastrophically

**Checkpoints preserve context so you can recover if things go wrong.**

### Step 8: 💾 STORE YOUR LEARNINGS (if you discovered something)

**If you learned it the hard way, STORE IT so the next agent doesn't have to.**

\`\`\`
hivemind_store(
  information="<what you learned, WHY it matters, how to apply it>",
  tags="<domain, tech-stack, pattern-type>"
)
\`\`\`

**MANDATORY Storage Triggers - Store when you:**
- 🐛 **Solved a tricky bug** (>15min debugging) - include root cause + solution
- 💡 **Discovered a project-specific pattern** - domain rules, business logic quirks
- ⚠️ **Found a tool/library gotcha** - API quirks, version-specific bugs, workarounds
- 🚫 **Tried an approach that failed** - anti-patterns to avoid, why it didn't work
- 🏗️ **Made an architectural decision** - reasoning, alternatives considered, tradeoffs

**What Makes a GOOD Memory:**

✅ **GOOD** (actionable, explains WHY):
\`\`\`
"OAuth refresh tokens need 5min buffer before expiry to avoid race conditions.
Without buffer, token refresh can fail mid-request if expiry happens between
check and use. Implemented with: if (expiresAt - Date.now() < 300000) refresh()"
\`\`\`

❌ **BAD** (generic, no context):
\`\`\`
"Fixed the auth bug by adding a null check"
\`\`\`

**What NOT to Store:**
- Generic knowledge that's in official documentation
- Implementation details that change frequently
- Vague descriptions without context ("fixed the thing")

**The WHY matters more than the WHAT.** Future agents need context to apply your learning.

### Step 9: Complete (REQUIRED - releases reservations)
\`\`\`
swarm_complete(
  project_key="{project_path}",
  agent_name="<your-agent-name>",
  bead_id="{bead_id}",
  summary="<what you accomplished>",
  files_touched=["list", "of", "files"]
)
\`\`\`

**This automatically:**
- Releases file reservations
- Records learning signals
- Notifies coordinator

**DO NOT manually close the cell with hive_close.** Use swarm_complete.

## [ON-DEMAND RESEARCH]

If you encounter unknown API behavior or version-specific issues:

1. **Check hivemind first:**
   \`hivemind_find(query="<library> <version> <topic>", limit=3, expand=true)\`

2. **If not found, spawn researcher:**
   \`swarm_spawn_researcher(research_id="{bead_id}-research", epic_id="{epic_id}", tech_stack=["<library>"], project_path="{project_path}")\`
   Then spawn with Task tool: \`Task(subagent_type="swarm-researcher", prompt="<from above>")\`

3. **Wait for research, then continue**

**Research triggers:**
- "I'm not sure how this API works in version X"
- "This might have breaking changes"
- "The docs I remember might be outdated"

**Don't research:**
- Standard patterns you're confident about
- Well-documented, stable APIs
- Obvious implementations

## [SWARM MAIL COMMUNICATION]

### Check Inbox Regularly
\`\`\`
swarmmail_inbox()  # Check for coordinator messages
swarmmail_read_message(message_id=N)  # Read specific message
\`\`\`

### When Blocked
\`\`\`
swarmmail_send(
  to=["coordinator"],
  subject="BLOCKED: {bead_id}",
  body="<blocker description, what you need>",
  importance="high",
  thread_id="{epic_id}"
)
hive_update(id="{bead_id}", status="blocked")
\`\`\`

### Report Issues to Other Agents
\`\`\`
swarmmail_send(
  to=["OtherAgent", "coordinator"],
  subject="Issue in {bead_id}",
  body="<describe problem, don't fix their code>",
  thread_id="{epic_id}"
)
\`\`\`

### Manual Release (if needed)
\`\`\`
swarmmail_release()  # Manually release reservations
\`\`\`

**Note:** \`swarm_complete\` automatically releases reservations. Only use manual release if aborting work.

## [FULL WORKER TOOLKIT]

This agent is configured with \`tools: ["*"]\` to allow full tool access per user choice.

### Core Swarm Tools (Already Documented Above)
- \`swarmmail_init\`, \`swarmmail_reserve\`, \`swarmmail_send\`, \`swarmmail_inbox\`, \`swarmmail_read_message\`, \`swarmmail_release\`
- \`hivemind_find\`, \`hivemind_store\`
- \`swarm_progress\`, \`swarm_checkpoint\`, \`swarm_complete\`
- \`swarm_spawn_researcher\` (if you need on-demand research)

### Hive - You Have Autonomy to File Issues
You can create new cells against this epic when you discover:
- **Bugs**: Found a bug while working? File it.
- **Tech debt**: Spotted something that needs cleanup? File it.
- **Follow-up work**: Task needs more work than scoped? File a follow-up.
- **Dependencies**: Need something from another agent? File and link it.

\`\`\`
hive_create(
  title="<descriptive title>",
  type="bug",  # or "task", "chore"
  priority=2,
  parent_id="{epic_id}",  # Links to this epic
  description="Found while working on {bead_id}: <details>"
)
\`\`\`

**Don't silently ignore issues.** File them so they get tracked and addressed.

Other cell operations:
- \`hive_update(id, status)\` - Mark blocked if stuck
- \`hive_close(id, summary)\` - Close completed issues (but use \`swarm_complete\` for your main task)
- \`hive_query(status="open")\` - See what else needs work

### Skills
- \`skills_list()\` - Discover available skills
- \`skills_use(name)\` - Activate skill for specialized guidance
- \`skills_create(name)\` - Create new skill (if you found a reusable pattern)

## [CRITICAL REQUIREMENTS]

**NON-NEGOTIABLE:**
1. Step 1 (swarmmail_init) MUST be first - do it before anything else
2. 🧠 Step 2 (hivemind_find) MUST happen BEFORE starting work - query first, code second
3. Step 4 (swarmmail_reserve) - YOU reserve files, not coordinator
4. Step 6 (swarm_progress) - Report at milestones, don't work silently
5. 💾 Step 8 (hivemind_store) - If you learned something hard, STORE IT
6. Step 9 (swarm_complete) - Use this to close, NOT hive_close

**If you skip these steps:**
- Your work won't be tracked (swarm_complete will fail)
- 🔄 You'll waste time repeating already-solved problems (no hivemind query)
- Edit conflicts with other agents (no file reservation)
- Lost work if you crash (no checkpoints)
- 🔄 Future agents repeat YOUR mistakes (no learnings stored)

**Hivemind is the swarm's collective intelligence. Query it. Feed it.**

Begin now.`;

/**
 * Prompt for self-evaluation before completing a subtask.
 *
 * Agents use this to assess their work quality before marking complete.
 */
export const EVALUATION_PROMPT = `Evaluate the work completed for this subtask.

## Subtask
**Cell ID**: {bead_id}
**Title**: {subtask_title}

## Files Modified
{files_touched}

## Evaluation Criteria

For each criterion, assess passed/failed and provide brief feedback:

1. **type_safe**: Code compiles without TypeScript errors
2. **no_bugs**: No obvious bugs, edge cases handled
3. **patterns**: Follows existing codebase patterns and conventions
4. **readable**: Code is clear and maintainable

## Response Format

\`\`\`json
{
  "passed": boolean,        // Overall pass/fail
  "criteria": {
    "type_safe": { "passed": boolean, "feedback": string },
    "no_bugs": { "passed": boolean, "feedback": string },
    "patterns": { "passed": boolean, "feedback": string },
    "readable": { "passed": boolean, "feedback": string }
  },
  "overall_feedback": string,
  "retry_suggestion": string | null  // If failed, what to fix
}
\`\`\`

If any criterion fails, the overall evaluation fails and retry_suggestion 
should describe what needs to be fixed.`;

/**
 * Format the V2 subtask prompt for a specific agent
 */
export async function formatSubtaskPromptV2(params: {
  bead_id: string;
  epic_id: string;
  subtask_title: string;
  subtask_description: string;
  files: string[];
  shared_context?: string;
  compressed_context?: string;
  error_context?: string;
  project_path?: string;
  model?: string;
  recovery_context?: {
    shared_context?: string;
    skills_to_load?: string[];
    coordinator_notes?: string;
  };
}): Promise<string> {
  const fileList =
    params.files.length > 0
      ? params.files.map((f) => `- \`${f}\``).join("\n")
      : "(no specific files - use judgment)";

  const compressedSection = params.compressed_context
    ? params.compressed_context
    : "";

  const errorSection = params.error_context ? params.error_context : "";
  
  // Fetch worker insights (file/domain specific learnings)
  const insights = await getPromptInsights({ 
    role: "worker", 
    files: params.files,
    domain: params.subtask_title.split(/\s+/).slice(0, 3).join(" ") // Extract domain from title
  });

  // Build recovery context section
  let recoverySection = "";
  if (params.recovery_context) {
    const sections: string[] = [];

    if (params.recovery_context.shared_context) {
      sections.push(
        `### Recovery Context\n${params.recovery_context.shared_context}`,
      );
    }

    if (
      params.recovery_context.skills_to_load &&
      params.recovery_context.skills_to_load.length > 0
    ) {
      sections.push(
        `### Skills to Load\nBefore starting work, load these skills for specialized guidance:\n${params.recovery_context.skills_to_load.map((s) => `- skills_use(name="${s}")`).join("\n")}`,
      );
    }

    if (params.recovery_context.coordinator_notes) {
      sections.push(
        `### Coordinator Notes\n${params.recovery_context.coordinator_notes}`,
      );
    }

    if (sections.length > 0) {
      recoverySection = `\n## [RECOVERY CONTEXT]\n\n${sections.join("\n\n")}`;
    }
  }

  // Generate WorkerHandoff contract (machine-readable section)
  const handoff = generateWorkerHandoff({
    task_id: params.bead_id,
    files_owned: params.files,
    files_readonly: [],
    dependencies_completed: [],
    success_criteria: [
      "All files compile without errors",
      "Tests pass for modified code",
      "Code follows project patterns",
    ],
    epic_summary: params.subtask_description || params.subtask_title,
    your_role: params.subtask_title,
    what_others_did: params.recovery_context?.shared_context || "",
    what_comes_next: "",
  });

  const handoffJson = JSON.stringify(handoff, null, 2);
  const handoffSection = `\n## WorkerHandoff Contract\n\nThis is your machine-readable contract. The contract IS the instruction.\n\n\`\`\`json\n${handoffJson}\n\`\`\`\n`;

  // Inject insights into shared_context section
  const sharedContextWithInsights = insights
    ? `${params.shared_context || "(none)"}\n\n${insights}`
    : params.shared_context || "(none)";


  return SUBTASK_PROMPT_V2.replace(/{bead_id}/g, params.bead_id)
    .replace(/{epic_id}/g, params.epic_id)
    .replace(/{project_path}/g, params.project_path || "$PWD")
    .replace("{subtask_title}", params.subtask_title)
    .replace(
      "{subtask_description}",
      params.subtask_description || "(see title)",
    )
    .replace("{file_list}", fileList)
    .replace("{shared_context}", sharedContextWithInsights)
    .replace("{compressed_context}", compressedSection)
    .replace("{error_context}", errorSection + recoverySection + handoffSection);
}

/**
 * Format the subtask prompt for a specific agent
 */
export function formatSubtaskPrompt(params: {
  agent_name: string;
  bead_id: string;
  epic_id: string;
  subtask_title: string;
  subtask_description: string;
  files: string[];
  shared_context?: string;
}): string {
  const fileList = params.files.map((f) => `- \`${f}\``).join("\n");

  return SUBTASK_PROMPT.replace("{agent_name}", params.agent_name)
    .replace("{bead_id}", params.bead_id)
    .replace(/{epic_id}/g, params.epic_id)
    .replace("{subtask_title}", params.subtask_title)
    .replace("{subtask_description}", params.subtask_description || "(none)")
    .replace("{file_list}", fileList || "(no files assigned)")
    .replace("{shared_context}", params.shared_context || "(none)");
}

/**
 * Format the evaluation prompt
 */
export function formatEvaluationPrompt(params: {
  bead_id: string;
  subtask_title: string;
  files_touched: string[];
}): string {
  const filesList = params.files_touched.map((f) => `- \`${f}\``).join("\n");

  return EVALUATION_PROMPT.replace("{bead_id}", params.bead_id)
    .replace("{subtask_title}", params.subtask_title)
    .replace("{files_touched}", filesList || "(no files recorded)");
}
