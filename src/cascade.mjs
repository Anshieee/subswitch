/**
 * SUB/SWITCH v3.7.0 — Deterministic Cascade Verifier (`strategy: "cascade"`).
 *
 * Strictly deterministic validation only: evaluates responses against tool-arg
 * schemas, finish/stop reasons, empty output checks, and bounded local JSON
 * Schema validation. Never invokes an LLM judge or remote oracle.
 */
import { validateJsonAgainstSchema } from './schema.mjs';

export const CASCADE_FAILURE_CODES = Object.freeze({
  MALFORMED_TOOL_ARGS: 'malformed_tool_args',
  CONTENT_FILTER: 'content_filter',
  EMPTY_OUTPUT: 'empty_output',
  FINISH_REASON_LENGTH: 'finish_reason_length',
  SCHEMA_MISMATCH: 'schema_mismatch',
});

export const DEFAULT_ESCALATE_ON = Object.freeze([
  CASCADE_FAILURE_CODES.SCHEMA_MISMATCH,
  CASCADE_FAILURE_CODES.EMPTY_OUTPUT,
  CASCADE_FAILURE_CODES.MALFORMED_TOOL_ARGS,
]);

export function normalizeCascadeConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const validCodes = new Set(Object.values(CASCADE_FAILURE_CODES));
  const rawList = Array.isArray(src.escalateOn) ? src.escalateOn : DEFAULT_ESCALATE_ON;
  const escalateOn = Array.from(new Set(
    rawList.map((v) => String(v || '').trim().toLowerCase()).filter((v) => validCodes.has(v))
  ));
  return {
    ...(src.enabled === true ? { enabled: true } : {}),
    escalateOn,
    escalateOnLengthWhenStructured: src.escalateOnLengthWhenStructured !== false,
    maxEscalations: Number.isFinite(Number(src.maxEscalations)) && Number(src.maxEscalations) >= 0
      ? Math.floor(Number(src.maxEscalations))
      : 2,
    requireComplete: Boolean(src.requireComplete),
  };
}

function isContentFiltered(resp) {
  const fr = String(resp?.finishReason ?? resp?.finish_reason ?? '').toLowerCase();
  const sr = String(resp?.stopReason ?? resp?.stop_reason ?? '').toLowerCase();
  if (fr === 'content_filter' || sr === 'refusal') return true;
  if (Array.isArray(resp?.output)) {
    return resp.output.some((item) => item && (item.type === 'refusal' || item.refusal === true));
  }
  return false;
}

function isLengthTruncated(resp) {
  const fr = String(resp?.finishReason ?? resp?.finish_reason ?? '').toLowerCase();
  const sr = String(resp?.stopReason ?? resp?.stop_reason ?? '').toLowerCase();
  const st = String(resp?.status ?? '').toLowerCase();
  const reason = String(resp?.incompleteReason ?? resp?.incomplete_details?.reason ?? '').toLowerCase();
  return fr === 'length' || sr === 'max_tokens' || st === 'incomplete' || reason === 'max_output_tokens';
}

function hasValidTextOrTools(resp) {
  const text = typeof resp?.text === 'string' ? resp.text.trim() : '';
  if (text.length > 0) return true;
  const toolCalls = Array.isArray(resp?.toolCalls) ? resp.toolCalls : [];
  return toolCalls.some((tc) => tc && (tc.name || tc.function?.name));
}

/**
 * Evaluate a buffered response payload (or pre-commit SSE accumulator state)
 * in the locked 5-step failure taxonomy order:
 *   1. MALFORMED_TOOL_ARGS
 *   2. CONTENT_FILTER (takes precedence over EMPTY_OUTPUT)
 *   3. EMPTY_OUTPUT
 *   4. FINISH_REASON_LENGTH
 *   5. SCHEMA_MISMATCH
 */
export function evaluateCascadeResponse(resp = {}, {
  cascadeConfig = {},
  responseSchema = null,
  responseFormat = null,
  toolPolicy = [],
  tier = 0,
  committed = false,
} = {}) {
  const cfg = normalizeCascadeConfig(cascadeConfig);
  const escalateSet = new Set(cfg.escalateOn);
  const evaluatedRules = [];
  let triggeredReason = null;
  const schemaErrors = [];

  const hasStructuredFormat = Boolean(
    responseSchema
    || (responseFormat && ['json_object', 'json_schema'].includes(String(responseFormat.type || '').toLowerCase()))
  );
  const lengthRuleEnabled = escalateSet.has(CASCADE_FAILURE_CODES.FINISH_REASON_LENGTH)
    || cfg.requireComplete
    || (cfg.escalateOnLengthWhenStructured && hasStructuredFormat);

  // 1. MALFORMED_TOOL_ARGS
  evaluatedRules.push(CASCADE_FAILURE_CODES.MALFORMED_TOOL_ARGS);
  const toolCalls = Array.isArray(resp?.toolCalls) ? resp.toolCalls : [];
  const policyByName = new Map(
    (Array.isArray(toolPolicy) ? toolPolicy : []).filter((p) => p && p.name).map((p) => [p.name, p])
  );
  let toolArgError = null;
  if (resp?.malformedToolArgs === true) {
    toolArgError = 'Tool call arguments failed validation';
  } else {
    for (const tc of toolCalls) {
      const name = tc?.name || tc?.function?.name || '';
      const rawArgs = tc?.arguments ?? tc?.function?.arguments;
      if (rawArgs === undefined || rawArgs === null) continue;
      let parsed = rawArgs;
      if (typeof rawArgs === 'string') {
        try {
          parsed = JSON.parse(rawArgs);
        } catch {
          toolArgError = `Invalid JSON arguments for tool "${name}"`;
          break;
        }
      }
      const policy = policyByName.get(name);
      if (policy?.argsSchema) {
        const res = validateJsonAgainstSchema(parsed, policy.argsSchema);
        if (!res.ok) {
          toolArgError = `Schema mismatch for tool "${name}": ${(res.errors || []).slice(0, 2).join('; ')}`;
          break;
        }
      }
    }
  }
  if (toolArgError) {
    triggeredReason = CASCADE_FAILURE_CODES.MALFORMED_TOOL_ARGS;
    schemaErrors.push(toolArgError);
  }

  // 2. CONTENT_FILTER (checked BEFORE EMPTY_OUTPUT so refusals are never misclassified)
  const contentFiltered = isContentFiltered(resp);
  if (!triggeredReason) {
    evaluatedRules.push(CASCADE_FAILURE_CODES.CONTENT_FILTER);
    if (contentFiltered) {
      triggeredReason = CASCADE_FAILURE_CODES.CONTENT_FILTER;
    }
  }

  // 3. EMPTY_OUTPUT (skip if content filtered; reasoning-only with no final text/tools fails)
  if (!triggeredReason && !contentFiltered) {
    evaluatedRules.push(CASCADE_FAILURE_CODES.EMPTY_OUTPUT);
    if (!hasValidTextOrTools(resp)) {
      triggeredReason = CASCADE_FAILURE_CODES.EMPTY_OUTPUT;
    }
  }

  // 4. FINISH_REASON_LENGTH
  if (!triggeredReason && lengthRuleEnabled) {
    evaluatedRules.push(CASCADE_FAILURE_CODES.FINISH_REASON_LENGTH);
    if (isLengthTruncated(resp)) {
      triggeredReason = CASCADE_FAILURE_CODES.FINISH_REASON_LENGTH;
    }
  }

  // 5. SCHEMA_MISMATCH (when responseSchema or json_object/json_schema requested)
  if (!triggeredReason && hasStructuredFormat) {
    evaluatedRules.push(CASCADE_FAILURE_CODES.SCHEMA_MISMATCH);
    const text = typeof resp?.text === 'string' ? resp.text.trim() : '';
    if (text.length > 0) {
      let parsed = null;
      let parseOk = false;
      try {
        parsed = JSON.parse(text);
        parseOk = true;
      } catch {
        triggeredReason = CASCADE_FAILURE_CODES.SCHEMA_MISMATCH;
        schemaErrors.push('Response is not valid JSON');
      }
      if (parseOk && responseSchema) {
        const res = validateJsonAgainstSchema(parsed, responseSchema);
        if (!res.ok) {
          triggeredReason = CASCADE_FAILURE_CODES.SCHEMA_MISMATCH;
          schemaErrors.push(...(res.errors || []).slice(0, 5));
        }
      }
    }
  }

  const shouldEscalateReason = Boolean(
    triggeredReason && (
      escalateSet.has(triggeredReason)
      || (triggeredReason === CASCADE_FAILURE_CODES.FINISH_REASON_LENGTH && lengthRuleEnabled)
    )
  );
  const accepted = !triggeredReason;
  const escalated = !committed && shouldEscalateReason;

  return {
    tier,
    evaluatedRules,
    triggeredReason,
    schemaErrors: schemaErrors.slice(0, 5),
    accepted,
    escalated,
    escalatedTo: null,
  };
}
