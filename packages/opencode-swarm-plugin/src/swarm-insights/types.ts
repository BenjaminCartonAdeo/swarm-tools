/**
 * Swarm Insights — shared types
 */
// ============================================================================
// Types
// ============================================================================

export interface StrategyInsight {
	strategy: string;
	successRate: number;
	totalAttempts: number;
	recommendation: string;
}

export interface FileInsight {
	file: string;
	failureCount: number;
	lastFailure: string | null;
	gotchas: string[];
}

export interface FileFailureHistory {
	file: string;
	rejectionCount: number;
	topIssues: string[];
}

export interface PatternInsight {
	pattern: string;
	frequency: number;
	recommendation: string;
}

export interface InsightsBundle {
	strategies?: StrategyInsight[];
	files?: FileInsight[];
	patterns?: PatternInsight[];
}

export interface FormatOptions {
	maxTokens?: number;
}

export interface RejectionReason {
	category: string;
	count: number;
	percentage: number;
}

export interface RejectionAnalytics {
	totalReviews: number;
	approved: number;
	rejected: number;
	approvalRate: number;
	topReasons: RejectionReason[];
}

export interface ViolationMetric {
	violationType: string;
	count: number;
	percentage: number;
}

export interface ViolationAnalytics {
	totalViolations: number;
	byType: ViolationMetric[];
	violationRate: number; // violations per 100 coordination actions
}

export interface CompactionPromptPreview {
	timestamp: string;
	length: number;
	preview?: string;
	confidence?: string;
}

export interface CompactionAnalytics {
	totalEvents: number;
	byType: {
		prompt_generated: number;
		detection_complete: number;
		context_injected: number;
		resumption_started: number;
		tool_call_tracked: number;
		[key: string]: number;
	};
	avgPromptSize: number;
	successRate: number;
	recentPrompts: CompactionPromptPreview[];
	byConfidence: {
		high: number;
		medium: number;
		low: number;
	};
}
