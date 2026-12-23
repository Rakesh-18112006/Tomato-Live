import { env } from '../../config/env.js';
import type { AuthPayload } from '../../types/express.js';
import { Errors } from '../../utils/errors.js';
import { logger } from '../../utils/logger.js';
import { Order } from '../orders/order.model.js';
import { assertCanViewOrder } from '../orders/order.service.js';
import {
  toolClassifyDelay,
  toolGetOrder,
  toolGetOrderEvents,
  toolGetRiderLocation,
  type DelayClassification,
  type ToolCallTrace,
} from './support.tools.js';

export interface SupportAnswer {
  answer: string;
  grounded: true;
  orderId: string;
  status: string;
  paymentStatus: string;
  etaMinutes: number | null;
  delayClassification: DelayClassification;
  toolCalls: ToolCallTrace[];
  engine: 'openai-tool-calling' | 'grounded-local-tools';
}

const OPENAI_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'get_order',
      description: 'Fetch the exact current state of an order from MongoDB.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_order_events',
      description: 'Fetch chronological order status history and dispatch offer attempts.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_rider_location',
      description: 'Fetch latest GPS coordinates, online status, and staleness for a rider.',
      parameters: {
        type: 'object',
        properties: { rider_id: { type: 'string' } },
        required: ['rider_id'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'classify_delay',
      description: 'Classify the exact ops delay reason for an order based on live DB evidence.',
      parameters: {
        type: 'object',
        properties: { order_id: { type: 'string' } },
        required: ['order_id'],
      },
    },
  },
];

async function executeTool(
  name: string,
  args: Record<string, unknown>,
  trace: ToolCallTrace[],
): Promise<unknown> {
  let result: unknown;
  if (name === 'get_order') {
    result = await toolGetOrder(String(args.order_id));
  } else if (name === 'get_order_events') {
    result = await toolGetOrderEvents(String(args.order_id));
  } else if (name === 'get_rider_location') {
    result = await toolGetRiderLocation(String(args.rider_id));
  } else if (name === 'classify_delay') {
    result = await toolClassifyDelay(String(args.order_id));
  } else {
    result = { error: `Unknown tool: ${name}` };
  }
  trace.push({ tool: name, args, result });
  return result;
}

function buildGroundedLocalAnswer(
  question: string,
  order: Awaited<ReturnType<typeof toolGetOrder>>,
  riderLoc: Awaited<ReturnType<typeof toolGetRiderLocation>> | null,
  delay: DelayClassification,
): string {
  if (!order.found) {
    return `I could not find that order in our system, so I cannot report a status.`;
  }

  const q = question.toLowerCase();
  const asksWhyLate = q.includes('late') || q.includes('delay') || q.includes('slow') || q.includes('why');

  const lines: string[] = [];
  lines.push(`Your order (${order.id}) is currently in status ${order.status}.`);

  if (order.paymentStatus && order.status === 'PLACED') {
    lines.push(`Payment status is ${order.paymentStatus}.`);
  }

  if (order.status !== 'DELIVERED' && order.status !== 'CANCELLED' && order.etaMinutes !== null) {
    lines.push(`Current estimated delivery time (ETA) is ${order.etaMinutes} minute(s).`);
  }

  if (order.assignedRiderId && riderLoc?.found) {
    if (riderLoc.isOnline && riderLoc.location) {
      lines.push(
        `Rider ${riderLoc.name} is online (last ping ${riderLoc.silentSeconds ?? 0}s ago) at (${riderLoc.location.lat.toFixed(4)}, ${riderLoc.location.lng.toFixed(4)}).`,
      );
    } else {
      lines.push(
        `Rider ${riderLoc.name} is currently offline (last ping ${riderLoc.silentSeconds ?? 'unknown'}s ago).`,
      );
    }
  } else if (order.status === 'READY') {
    lines.push('No rider is assigned yet; our dispatch queue is assigning the nearest available rider.');
  }

  if (order.batchId) {
    lines.push(`This order is batched on shared route ${order.batchId}.`);
  }

  if (asksWhyLate || delay.isLate) {
    lines.push(`Delay classification (${delay.reason}): ${delay.summary}`);
  }

  return lines.join(' ');
}

async function tryOpenAiToolCalling(
  question: string,
  orderId: string,
  trace: ToolCallTrace[],
): Promise<string | null> {
  if (!env.OPENAI_API_KEY) return null;

  try {
    const messages: Array<Record<string, unknown>> = [
      {
        role: 'system',
        content:
          'You are Tomato Live support. You MUST call tools to read real order, event, rider, and delay data before answering. NEVER invent, guess, or assume any status, ETA, or rider location. Quote exact status names (e.g. PLACED, ACCEPTED, READY, PICKED_UP, DELIVERED, CANCELLED) and delay reason codes returned by tools.',
      },
      {
        role: 'user',
        content: `Order ID: ${orderId}\nCustomer question: ${question}`,
      },
    ];

    for (let round = 0; round < 4; round++) {
      const response = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.OPENAI_API_KEY}`,
        },
        body: JSON.stringify({
          model: env.OPENAI_MODEL,
          temperature: 0,
          messages,
          tools: OPENAI_TOOLS,
          tool_choice: round === 0 ? 'required' : 'auto',
        }),
      });

      if (!response.ok) {
        logger.warn('OpenAI API returned non-200, using grounded local tool engine', {
          status: response.status,
        });
        return null;
      }

      const data = (await response.json()) as {
        choices?: Array<{
          message: {
            role: string;
            content?: string | null;
            tool_calls?: Array<{
              id: string;
              function: { name: string; arguments: string };
            }>;
          };
        }>;
      };

      const msg = data.choices?.[0]?.message;
      if (!msg) return null;

      if (!msg.tool_calls || msg.tool_calls.length === 0) {
        return msg.content ?? null;
      }

      messages.push(msg);

      for (const call of msg.tool_calls) {
        let parsedArgs: Record<string, unknown> = {};
        try {
          parsedArgs = JSON.parse(call.function.arguments || '{}');
        } catch {
          parsedArgs = { order_id: orderId };
        }
        const toolResult = await executeTool(call.function.name, parsedArgs, trace);
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify(toolResult),
        });
      }
    }
  } catch (err) {
    logger.warn('OpenAI tool-calling failed, falling back to grounded local engine', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  return null;
}

export async function askSupport(input: {
  question: string;
  orderId: string;
  user: AuthPayload;
}): Promise<SupportAnswer> {
  const orderDoc = await Order.findById(input.orderId);
  if (!orderDoc) {
    throw Errors.notFound(`Order ${input.orderId} not found`);
  }
  assertCanViewOrder(orderDoc, input.user);

  const trace: ToolCallTrace[] = [];

  // Always try live OpenAI tool-calling first if API key is present
  const llmAnswer = await tryOpenAiToolCalling(input.question, input.orderId, trace);

  // Ensure core ground-truth tool calls ran so response always has verified facts + delay classification
  const existingOrderTrace = trace.find((t) => t.tool === 'get_order');
  const orderData = (existingOrderTrace
    ? existingOrderTrace.result
    : await executeTool('get_order', { order_id: input.orderId }, trace)) as Awaited<
    ReturnType<typeof toolGetOrder>
  >;

  if (!trace.some((t) => t.tool === 'get_order_events')) {
    await executeTool('get_order_events', { order_id: input.orderId }, trace);
  }

  let riderLoc: Awaited<ReturnType<typeof toolGetRiderLocation>> | null = null;
  if (orderData.found && orderData.assignedRiderId) {
    const existingRiderTrace = trace.find((t) => t.tool === 'get_rider_location');
    riderLoc = (existingRiderTrace
      ? existingRiderTrace.result
      : await executeTool(
          'get_rider_location',
          { rider_id: orderData.assignedRiderId },
          trace,
        )) as Awaited<ReturnType<typeof toolGetRiderLocation>>;
  }

  const existingDelayTrace = trace.find((t) => t.tool === 'classify_delay');
  const delayClassification = (existingDelayTrace
    ? existingDelayTrace.result
    : await executeTool('classify_delay', { order_id: input.orderId }, trace)) as DelayClassification;

  const finalAnswer =
    llmAnswer ?? buildGroundedLocalAnswer(input.question, orderData, riderLoc, delayClassification);

  return {
    answer: finalAnswer,
    grounded: true,
    orderId: input.orderId,
    status: (orderData.found && orderData.status) ? orderData.status : 'UNKNOWN',
    paymentStatus: (orderData.found && orderData.paymentStatus) ? orderData.paymentStatus : 'UNKNOWN',
    etaMinutes: orderData.found ? (orderData.etaMinutes ?? null) : null,
    delayClassification,
    toolCalls: trace,
    engine: llmAnswer ? 'openai-tool-calling' : 'grounded-local-tools',
  };
}
