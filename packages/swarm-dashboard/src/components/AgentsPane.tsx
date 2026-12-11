/**
 * Agents pane component
 * 
 * Shows active agents grouped by project with real-time updates via SSE.
 * Uses WebTUI theme variables for dark/light mode support.
 */

import { useState } from "react";
import { AgentCard } from "./AgentCard";
import { useAgentGroups } from "../hooks/useAgentGroups";
import type { AgentEvent, ConnectionState } from "../lib/types";

export interface AgentsPaneProps {
  /** Events array from useSwarmEvents or useWebSocket hook */
  events: AgentEvent[];
  /** Connection state */
  state: ConnectionState | "disconnected";
}

export function AgentsPane({ events, state }: AgentsPaneProps) {
  console.log("[AgentsPane] events:", events.length, "state:", state);
  
  // Track collapsed projects
  const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(new Set());
  
  const projectGroups = useAgentGroups(events);

  const toggleProject = (projectKey: string) => {
    setCollapsedProjects((prev) => {
      const next = new Set(prev);
      if (next.has(projectKey)) {
        next.delete(projectKey);
      } else {
        next.add(projectKey);
      }
      return next;
    });
  };

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        height: "100%",
        backgroundColor: "var(--background1)",
        borderRadius: "0.5rem",
        border: "1px solid var(--surface0, #313244)",
        overflow: "hidden",
      }}
    >
      {/* Header with connection state */}
      <div
        style={{
          padding: "0.75rem 1rem",
          borderBottom: "1px solid var(--surface0, #313244)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
        }}
      >
        <h2
          style={{
            fontSize: "1.125rem",
            fontWeight: 600,
            color: "var(--foreground0)",
            margin: 0,
          }}
        >
          Agents
        </h2>
        <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }}>
          <span
            style={{
              height: "0.5rem",
              width: "0.5rem",
              borderRadius: "50%",
              backgroundColor:
                state === "connected"
                  ? "var(--green, #a6e3a1)"
                  : state === "connecting" || state === "reconnecting"
                    ? "var(--yellow, #f9e2af)"
                    : "var(--red, #f38ba8)",
              animation:
                state === "connecting" || state === "reconnecting"
                  ? "pulse 2s infinite"
                  : "none",
            }}
            title={state}
          />
          <span
            style={{
              fontSize: "0.75rem",
              // WCAG AA: --subtext0 gives 6.8:1 contrast
              color: "var(--subtext0, #a6adc8)",
              textTransform: "capitalize",
            }}
          >
            {state}
          </span>
        </div>
      </div>

      {/* Project groups */}
      <div style={{ flex: 1, overflowY: "auto", padding: "0.5rem" }}>
        {projectGroups.length === 0 ? (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              height: "100%",
              color: "var(--overlay1, #7f849c)",
              textAlign: "center",
              padding: "2rem",
            }}
          >
            <p style={{ margin: 0 }}>No agents</p>
            <p style={{ margin: "0.25rem 0 0", fontSize: "0.75rem" }}>
              Agents appear when they register
            </p>
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
            {projectGroups.map((project) => {
              const isCollapsed = collapsedProjects.has(project.projectKey);
              
              return (
                <div key={project.projectKey}>
                  {/* Project header */}
                  <div
                    data-project-header
                    onClick={() => toggleProject(project.projectKey)}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "0.5rem",
                      padding: "0.5rem",
                      cursor: "pointer",
                      borderRadius: "0.25rem",
                      transition: "background-color 0.2s",
                      userSelect: "none",
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.backgroundColor = "var(--surface0, #313244)";
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.backgroundColor = "transparent";
                    }}
                  >
                    {/* Project status indicator */}
                    <span
                      style={{
                        height: "0.5rem",
                        width: "0.5rem",
                        borderRadius: "50%",
                        backgroundColor: project.hasActiveAgent
                          ? "var(--green, #a6e3a1)"
                          : "var(--overlay0, #6c7086)",
                        flexShrink: 0,
                      }}
                      title={project.hasActiveAgent ? "Active" : "Idle"}
                    />
                    
                    {/* Collapse/expand arrow */}
                    <span
                      style={{
                        fontSize: "0.75rem",
                        color: "var(--subtext0, #a6adc8)",
                        transition: "transform 0.2s",
                        transform: isCollapsed ? "rotate(-90deg)" : "rotate(0deg)",
                      }}
                    >
                      ▼
                    </span>
                    
                    {/* Project name */}
                    <span
                      style={{
                        fontSize: "0.875rem",
                        fontWeight: 500,
                        color: "var(--subtext1, #bac2de)",
                        flex: 1,
                      }}
                    >
                      {project.displayName}
                    </span>
                    
                    {/* Agent count */}
                    <span
                      style={{
                        fontSize: "0.75rem",
                        color: "var(--overlay1, #7f849c)",
                        fontFamily: "monospace",
                      }}
                    >
                      {project.agents.length} {project.agents.length === 1 ? "agent" : "agents"}
                    </span>
                  </div>
                  
                  {/* Agent cards */}
                  {!isCollapsed && (
                    <div
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: "0.5rem",
                        paddingLeft: "1.5rem",
                        marginTop: "0.5rem",
                      }}
                    >
                      {project.agents.map((agent) => (
                        <AgentCard
                          key={agent.name}
                          name={agent.name}
                          status={agent.status}
                          lastActiveTime={agent.lastActiveTime}
                          currentTask={agent.currentTask}
                        />
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
