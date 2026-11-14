import { metadataCorsOptionsRequestHandler, protectedResourceHandlerClerk } from '@clerk/mcp-tools/next';

/** RFC 9728: tells an MCP client which authorization server protects /mcp. */
export const GET = protectedResourceHandlerClerk({ scopes_supported: ['profile', 'email'] });
export const OPTIONS = metadataCorsOptionsRequestHandler();
