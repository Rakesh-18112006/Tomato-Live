export const openApiSpec = {
  openapi: '3.1.0',
  info: {
    title: 'Tomato Live API',
    version: '1.0.0',
    description:
      'High-concurrency order dispatch, geospatial rider location tracking, live SSE ETA streaming, HMAC-signed payment webhooks, and grounded AI support backend.',
  },
  servers: [
    { url: 'http://localhost:4000', description: 'Local development server' },
  ],
  tags: [
    { name: 'Health', description: 'Service liveness & readiness' },
    { name: 'Auth', description: 'JWT authentication & roles (M1)' },
    { name: 'Eval', description: 'Automated evaluation test hooks' },
    { name: 'Orders', description: 'Order lifecycle, state machine & idempotency (M2)' },
    { name: 'Payments', description: 'Signed HMAC-SHA256 webhook processing (M6)' },
    { name: 'Riders', description: 'Location ingestion, geo queries & offline detection (M3)' },
    { name: 'Dispatch', description: 'Async queue, offers, batching & surge (M4 + Bonus)' },
    { name: 'Tracking', description: 'Realtime SSE tracking & ETA updates (M5)' },
    { name: 'Support', description: 'Grounded AI support & delay classifier (M7)' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: {
        type: 'http',
        scheme: 'bearer',
        bearerFormat: 'JWT',
      },
    },
    schemas: {
      ErrorResponse: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            properties: {
              code: { type: 'string', example: 'ILLEGAL_STATE_TRANSITION' },
              message: { type: 'string' },
              details: {},
            },
            required: ['code', 'message'],
          },
        },
      },
      LatLng: {
        type: 'object',
        properties: {
          lat: { type: 'number', example: 12.9716 },
          lng: { type: 'number', example: 77.5946 },
        },
        required: ['lat', 'lng'],
      },
      Order: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          status: {
            type: 'string',
            enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
          },
          total: { type: 'number', example: 350 },
          subtotal: { type: 'number' },
          deliveryFee: { type: 'number' },
          surgeMultiplier: { type: 'number', example: 1 },
          paymentStatus: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'FAILED', 'REFUNDED'] },
          assignedRiderId: { type: 'string', nullable: true },
          batchId: { type: 'string', nullable: true },
          etaMinutes: { type: 'integer', nullable: true },
          estimatedDeliveryAt: { type: 'string', format: 'date-time', nullable: true },
        },
        required: ['id', 'status', 'total'],
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Health check',
        responses: { '200': { description: 'Service is healthy' } },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Register a customer, restaurant, rider, or admin user',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['name', 'email', 'password'],
                properties: {
                  name: { type: 'string' },
                  email: { type: 'string', format: 'email' },
                  password: { type: 'string', minLength: 6 },
                  role: { type: 'string', enum: ['customer', 'restaurant', 'rider', 'admin'] },
                  capacity: { type: 'integer', default: 2 },
                  location: { $ref: '#/components/schemas/LatLng' },
                },
              },
            },
          },
        },
        responses: { '201': { description: 'User created with JWT token' } },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Login and obtain JWT token',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['email', 'password'],
                properties: {
                  email: { type: 'string' },
                  password: { type: 'string' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Authenticated with JWT token' } },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Eval'],
        summary: 'Provision test riders, restaurants, and customers (requires ENABLE_EVAL_HOOKS=true)',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  riders: { type: 'integer', example: 5 },
                  restaurants: { type: 'integer', example: 2 },
                  customers: { type: 'integer', example: 3 },
                  near: { $ref: '#/components/schemas/LatLng' },
                  rider_capacity: { type: 'integer', example: 2 },
                },
              },
            },
          },
        },
        responses: {
          '201': {
            description: 'Provisioned actors with JWT tokens',
          },
          '403': { description: 'Eval hooks disabled' },
        },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Create an order idempotently',
        security: [{ bearerAuth: [] }],
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string' },
            description: 'Unique client key preventing duplicate order creation',
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['restaurant_id', 'dropoff'],
                properties: {
                  restaurant_id: { type: 'string' },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        name: { type: 'string' },
                        quantity: { type: 'integer' },
                        price: { type: 'number' },
                      },
                    },
                  },
                  dropoff: { $ref: '#/components/schemas/LatLng' },
                },
              },
            },
          },
        },
        responses: {
          '201': { description: 'Order created', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '200': { description: 'Idempotent replay returned existing order' },
          '409': { description: 'Idempotency key reused with conflicting payload' },
        },
      },
      get: {
        tags: ['Orders'],
        summary: 'List orders visible to the authenticated user',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'List of orders' } },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get order details including id, status, and total',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': { description: 'Order JSON', content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } } },
          '404': { description: 'Order not found' },
        },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: 'Transition order status via strict state machine',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['status'],
                properties: {
                  status: {
                    type: 'string',
                    enum: ['ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
                  },
                  note: { type: 'string' },
                  reason: { type: 'string' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Updated order' },
          '409': { description: 'Illegal state transition or payment required' },
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Tracking'],
        summary: 'Subscribe to live SSE stream (status, rider GPS location, ETA)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'token', in: 'query', required: false, schema: { type: 'string' }, description: 'Optional JWT for EventSource' },
        ],
        responses: {
          '200': { description: 'text/event-stream emitting snapshot, order.status, order.assigned, order.location events' },
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: 'Ingest high-frequency rider GPS location ping (write-coalesced)',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['lat', 'lng'],
                properties: {
                  lat: { type: 'number' },
                  lng: { type: 'number' },
                  heading: { type: 'number' },
                  speedKmh: { type: 'number' },
                },
              },
            },
          },
        },
        responses: { '200': { description: 'Location ingested & active order ETAs broadcast' } },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Dispatch'],
        summary: 'List pending dispatch offers for a rider',
        security: [{ bearerAuth: [] }],
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
        responses: {
          '200': {
            description: 'Active non-expired offers ({ offers: [{ offer_id, order_id }] })',
          },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Dispatch'],
        summary: 'Atomically accept a dispatch offer (3-phase CAS + compensation)',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: {
          '200': { description: 'Offer accepted and order assigned atomically' },
          '409': { description: 'Rider at capacity or order already assigned' },
          '410': { description: 'Offer expired past 30s timeout' },
        },
      },
    },
    '/api/riders/{id}/offers/{offerId}/decline': {
      post: {
        tags: ['Dispatch'],
        summary: 'Decline a dispatch offer and advance to next nearest rider',
        security: [{ bearerAuth: [] }],
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'offerId', in: 'path', required: true, schema: { type: 'string' } },
        ],
        responses: { '200': { description: 'Offer declined & order re-queued' } },
      },
    },
    '/api/dispatch/metrics': {
      get: {
        tags: ['Dispatch'],
        summary: 'Live queue depth, surge multiplier, batching stats, and fleet snapshot',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Dispatch metrics snapshot' } },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Signed payment provider webhook (HMAC-SHA256 + anti-replay + idempotent)',
        parameters: [
          {
            name: 'X-Signature',
            in: 'header',
            required: true,
            schema: { type: 'string', example: 't=1700000000,v1=<hex hmac-sha256>' },
          },
        ],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['id', 'type', 'data'],
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string', enum: ['payment.succeeded', 'payment.failed'] },
                  data: {
                    type: 'object',
                    required: ['order_id', 'amount'],
                    properties: {
                      order_id: { type: 'string' },
                      amount: { type: 'number' },
                    },
                  },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Webhook processed or idempotent duplicate acknowledged' },
          '400': { description: 'Amount mismatch' },
          '401': { description: 'Missing, malformed, forged, or expired signature' },
        },
      },
    },
    '/api/support/ask': {
      post: {
        tags: ['Support'],
        summary: 'Grounded AI support answering order status and delay questions via tool calls',
        security: [{ bearerAuth: [] }],
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['order_id', 'question'],
                properties: {
                  order_id: { type: 'string' },
                  question: { type: 'string', example: 'Where is my order and why is it late?' },
                },
              },
            },
          },
        },
        responses: {
          '200': { description: 'Grounded answer, delayClassification, and toolCalls trace' },
        },
      },
    },
    '/api/support/delays': {
      get: {
        tags: ['Support'],
        summary: 'Ops delay reason summary across all active orders',
        security: [{ bearerAuth: [] }],
        responses: { '200': { description: 'Aggregated delay reason counts and per-order evidence' } },
      },
    },
  },
};
