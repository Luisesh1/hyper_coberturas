const { z } = require('zod');

// La petición de autorización tal como llegó. Lo que falte o sobre lo mira el servicio, que lo explica en español.
const request = z.record(z.string(), z.string().max(4_096));

const consentSchema = z.object({ request });
const consentDecisionSchema = z.object({ request, ticket: z.string().max(200), decision: z.enum(['approve', 'deny']) });

module.exports = { consentDecisionSchema, consentSchema };
