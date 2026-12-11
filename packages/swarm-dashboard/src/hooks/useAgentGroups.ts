/**
 * Agent grouping hook
 *
 * Projects the raw event stream into per-project agent groups. The pane
 * component stays presentational: it renders whatever this hook returns.
 */

import { useMemo } from "react";
import type {
  AgentActiveEvent,
  AgentEvent,
  AgentRegisteredEvent,
  TaskCompletedEvent,
  TaskProgressEvent,
  TaskStartedEvent,
} from "../lib/types";

export interface Agent {
  name: string;
  status: "active" | "idle";
  lastActiveTime: number;
  currentTask?: string;
  projectKey: string;
}

export interface ProjectGroup {
  projectKey: string;
  displayName: string;
  agents: Agent[];
  hasActiveAgent: boolean;
  lastActivityTime: number;
}

/**
 * Agent is considered active if last seen within 5 minutes
 */
export const ACTIVE_THRESHOLD_MS = 5 * 60 * 1000;

/**
 * Get display name for project path (last 2 segments for long paths)
 */
export function getProjectDisplayName(projectKey: string): string {
  const parts = projectKey.split('/').filter(Boolean);
  if (parts.length <= 2) {
    return parts.join('/') || projectKey;
  }
  return parts.slice(-2).join('/');
}

function getEventsByType<T extends AgentEvent["type"]>(events: AgentEvent[], type: T) {
  return events.filter((e) => e.type === type) as Extract<AgentEvent, { type: T }>[];
}

/**
 * Fold registrations and task events into a per-agent view.
 */
function buildAgentMap(events: AgentEvent[]): Map<string, Agent> {
  const agentMap = new Map<string, Agent>();

  // Initialize from registrations
  for (const event of getEventsByType(events, "agent_registered") as AgentRegisteredEvent[]) {
    agentMap.set(event.agent_name, {
      name: event.agent_name,
      status: "idle",
      lastActiveTime: event.timestamp,
      currentTask: event.task_description,
      projectKey: event.project_key,
    });
  }

  // Update with active pings
  for (const event of getEventsByType(events, "agent_active") as AgentActiveEvent[]) {
    const agent = agentMap.get(event.agent_name);
    if (agent) {
      agent.lastActiveTime = Math.max(agent.lastActiveTime, event.timestamp);
    }
  }

  // Update with task events
  for (const event of getEventsByType(events, "task_started") as TaskStartedEvent[]) {
    const agent = agentMap.get(event.agent_name);
    if (agent) {
      agent.lastActiveTime = Math.max(agent.lastActiveTime, event.timestamp);
      agent.currentTask = event.bead_id;
    }
  }

  for (const event of getEventsByType(events, "task_progress") as TaskProgressEvent[]) {
    const agent = agentMap.get(event.agent_name);
    if (agent) {
      agent.lastActiveTime = Math.max(agent.lastActiveTime, event.timestamp);
      if (event.message) {
        agent.currentTask = event.message;
      }
    }
  }

  for (const event of getEventsByType(events, "task_completed") as TaskCompletedEvent[]) {
    const agent = agentMap.get(event.agent_name);
    if (agent) {
      agent.lastActiveTime = Math.max(agent.lastActiveTime, event.timestamp);
      agent.currentTask = undefined;
    }
  }

  return agentMap;
}

/**
 * Convert the agent map into sorted, project-scoped groups.
 */
function groupByProject(agentMap: Map<string, Agent>, now: number): ProjectGroup[] {
  const projectMap = new Map<string, ProjectGroup>();

  for (const agent of agentMap.values()) {
    agent.status = now - agent.lastActiveTime < ACTIVE_THRESHOLD_MS ? "active" : "idle";

    if (!projectMap.has(agent.projectKey)) {
      projectMap.set(agent.projectKey, {
        projectKey: agent.projectKey,
        displayName: getProjectDisplayName(agent.projectKey),
        agents: [],
        hasActiveAgent: false,
        lastActivityTime: 0,
      });
    }

    const project = projectMap.get(agent.projectKey)!;
    project.agents.push(agent);
    if (agent.status === "active") {
      project.hasActiveAgent = true;
    }
    project.lastActivityTime = Math.max(project.lastActivityTime, agent.lastActiveTime);
  }

  // Sort agents within each project (active first, then by last active time)
  for (const project of projectMap.values()) {
    project.agents.sort((a, b) => {
      if (a.status !== b.status) {
        return a.status === "active" ? -1 : 1;
      }
      return b.lastActiveTime - a.lastActiveTime;
    });
  }

  // Sort projects: active first, then by most recent activity
  return Array.from(projectMap.values()).sort((a, b) => {
    if (a.hasActiveAgent !== b.hasActiveAgent) {
      return a.hasActiveAgent ? -1 : 1;
    }
    return b.lastActivityTime - a.lastActivityTime;
  });
}

/**
 * Derive project groups from an event stream.
 */
export function buildAgentGroups(events: AgentEvent[], now = Date.now()): ProjectGroup[] {
  console.log("[AgentsPane] Computing agents from", events.length, "events");
  return groupByProject(buildAgentMap(events), now);
}

/**
 * Memoized project groups for the agents pane.
 */
export function useAgentGroups(events: AgentEvent[]): ProjectGroup[] {
  return useMemo(() => buildAgentGroups(events), [events]);
}
