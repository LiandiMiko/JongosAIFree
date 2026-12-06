/**
 * Agent facade — single entry point used by Telegram & WebUI.
 * Bridges the modular agent (src/agent/) with the approval system.
 */
const { runAgentLoop } = require('./agent/loop');
const { executeApprovedTool } = require('./agent/tool-executor');
const {
  approveRequest,
  denyRequest,
  consumeApproval,
  getApproval,
} = require('./approval');
const { addMessage, getHistory, toLlmHistory } = require('./memory');

/**
 * Run the multi-step agent.
 * @param {string} text - user message
 * @param {object} config
 * @param {object} meta - { userId, source, ... }
 * @returns structured result for telegram/webui
 */
async function runAgent(text, config = {}, meta = {}) {
  const userId = meta.userId || 'anonymous';

  try {
    const planSkill = require('../skills/agent-plan');
    if (planSkill.trigger(text)) {
      const answer = await planSkill.run(text, { userId, config });
      try {
        await addMessage(userId, 'user', text);
        await addMessage(userId, 'assistant', answer);
      } catch (e) {
        console.log('[agent-loop] memory save skipped:', e.message);
      }
      return { status: 'answered', answer };
    }

    const taskSkill = require('../skills/agent-task');
    if (taskSkill.trigger(text)) {
      const answer = await taskSkill.run(text, { userId, config });
      try {
        await addMessage(userId, 'user', text);
        await addMessage(userId, 'assistant', answer);
      } catch (e) {
        console.log('[agent-loop] memory save skipped:', e.message);
      }
      return { status: 'answered', answer };
    }

    const traceSkill = require('../skills/agent-trace');
    if (traceSkill.trigger(text)) {
      const answer = await traceSkill.run(text, { userId, config });
      try {
        await addMessage(userId, 'user', text);
        await addMessage(userId, 'assistant', answer);
      } catch (e) {
        console.log('[agent-loop] memory save skipped:', e.message);
      }
      return { status: 'answered', answer };
    }

    // Central status short-circuit (Telegram + WebUI + any caller)
    try {
      const { isProviderStatusQuery, formatProviderStatus } = require('./status-report');
      if (isProviderStatusQuery(text)) {
        const answer = formatProviderStatus({ html: false });
        try {
          await addMessage(userId, 'user', text);
          await addMessage(userId, 'assistant', answer);
        } catch (e) {
          console.log('[agent-loop] memory save skipped:', e.message);
        }
        return { status: 'answered', answer };
      }
    } catch (e) {
      console.log('[agent-loop] status check skipped:', e.message);
    }

    const hasInFlightHistory = Array.isArray(meta.history) && meta.history.length > 0;
    let history = hasInFlightHistory ? meta.history : [];
    // Approval continuation already carries the in-flight LLM stack (+ toolResult).
    if (!meta.toolResult && !hasInFlightHistory) {
      try {
        history = toLlmHistory(await getHistory(userId));
      } catch (e) {
        console.log('[agent-loop] history load skipped:', e.message);
        history = [];
      }
    }

    const result = await runAgentLoop(text, config, {
      ...meta,
      userId,
      history,
      source: meta.source || 'telegram',
    });

    // Persist the user turn even if a high-risk tool is waiting for approval.
    if (result.status === 'answered' || result.status === 'approval_required') {
      try {
        await addMessage(userId, 'user', text);
        if (result.status === 'answered') {
          await addMessage(userId, 'assistant', result.answer);
        }
      } catch (e) {
        console.log('[agent-loop] memory save skipped:', e.message);
      }
    }

    return result;
  } catch (err) {
    console.error('[agent-loop] runAgent error:', err.message);
    return {
      status: 'error',
      message: `Terjadi kesalahan: ${err.message}`,
    };
  }
}

/**
 * After user clicks Allow on Telegram:
 * 1. Mark approval as approved
 * 2. Consume it
 * 3. Execute the tool
 */
async function executeApprovedRequest(requestId, userId, meta = {}) {
  // K-02: NO auto-approve. This function only executes requests that are
  // ALREADY approved (e.g. via the Telegram Allow button, which calls
  // approveRequest first). A still-pending request is an error, not an
  // implicit approval — auto-approving here was the self-approve bypass.
  const existing = getApproval(requestId);
  if (!existing) {
    return {
      status: 'error',
      message: 'Approval request tidak ditemukan atau sudah expired.',
    };
  }

  if (existing.status === 'pending') {
    return {
      status: 'error',
      message: 'Request belum approved. Setujui dulu lewat Telegram/WebUI yang terautentikasi.',
    };
  } else if (existing.status !== 'approved') {
    return {
      status: 'error',
      message: `Request berstatus "${existing.status}", tidak bisa dieksekusi.`,
    };
  }

  const consumed = consumeApproval(requestId, userId);
  if (!consumed.success) {
    return {
      status: 'error',
      message: consumed.reason || 'Gagal consume approval.',
    };
  }

  const request = consumed.request;
  const execResult = await executeApprovedTool(request, {
    ...meta,
    userId,
    config: meta.config || {},
    source: 'approval',
  });

  return execResult;
}

/**
 * Continue the agent loop after a tool was approved & executed.
 */
async function continueAgentAfterApproval(execResult, config = {}, meta = {}) {
  if (!execResult || execResult.status !== 'executed') {
    return {
      status: 'error',
      message: execResult?.message || execResult?.error || 'Tool execution gagal.',
    };
  }

  const request = execResult.request;
  const continuation = (request && request.continuation) || {};
  const userId = meta.userId || request.userId || 'anonymous';

  // Re-enter the agent loop with the tool result injected
  const result = await runAgentLoop(
    continuation.userText || `Lanjutkan setelah tool ${execResult.tool}`,
    config,
    {
      userId,
      source: meta.source || 'approval',
      history: continuation.history || [],
      // Reset step budget after approval so multi-step (create→append→final) can finish
      step: 0,
      toolsUsed: continuation.toolsUsed || [execResult.tool],
      toolResult: {
        tool: execResult.tool,
        output: execResult.output,
      },
    }
  );

  if (result.status === 'answered') {
    try {
      await addMessage(userId, 'assistant', result.answer);
    } catch (e) {
      console.log('[agent-loop] memory save skipped:', e.message);
    }
  }

  return result;
}

/**
 * Simple processMessage for WebUI / backward compat.
 * Returns a plain string reply.
 */
async function processMessage(userId, text, config) {
  try {
    const { isProviderStatusQuery, formatProviderStatus } = require('./status-report');
    if (isProviderStatusQuery(text)) {
      return formatProviderStatus({ html: false });
    }
  } catch (_) {}

  const result = await runAgent(text, config, {
    userId,
    source: 'webui',
  });

  if (result.status === 'answered') {
    return result.answer;
  }
  if (result.status === 'approval_required') {
    return (
      `🔐 Tool high-risk membutuhkan approval.\n\n` +
      `Tool: ${result.tool}\n` +
      `Risk: ${result.policy?.label || 'HIGH'}\n` +
      `ID: ${result.requestId}\n\n` +
      `Gunakan Telegram bot untuk approve, atau jalankan ulang dari chat yang mendukung approval.`
    );
  }
  return result.message || 'Terjadi kesalahan.';
}

module.exports = {
  runAgent,
  executeApprovedRequest,
  continueAgentAfterApproval,
  processMessage,
  // re-export deny for telegram
  denyRequest,
  getApproval,
};
