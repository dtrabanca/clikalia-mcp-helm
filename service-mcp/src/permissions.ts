/**
 * Role-based access control via Entra app roles.
 *
 * HOW IT WORKS
 * ───────────
 * When AUTH_MODE=oauth, the MCP reads the `roles` claim from the inbound
 * access token (issued for your resource app registration). The roles listed
 * here must match exactly the App Role values defined in your Entra app manifest.
 *
 * SETUP IN ENTRA
 * ──────────────
 * 1. Open your resource app registration → App roles → Create app role.
 * 2. Create one role per entry below. "Value" must match the string in ROLES.
 * 3. In Enterprise Applications → your resource app → Users and groups,
 *    assign the roles to the users or groups that should have access.
 *
 * CUSTOMISATION
 * ─────────────
 * - Rename ROLES values to match your domain (e.g. "reports.read", "admin.write").
 * - Add tool names to READ_TOOLS / WRITE_TOOLS as you add tools.
 * - The write role always inherits all read permissions.
 * - Any tool not listed in either set is DENIED by default.
 *
 * If your MCP does not use Entra app roles (AUTH_MODE=api-key or none),
 * this file is not used and you can leave it as-is.
 */

// TODO: rename these values to match your Entra app role definitions.
export const ROLES = {
  READ:  "service.read",
  WRITE: "service.write",
} as const;

// TODO: list every tool name that requires at least service.read.
const READ_TOOLS = new Set<string>([
  "list_items",
  // e.g. "get_item", "search_items"
]);

// TODO: list every tool name that requires service.write.
// The write role automatically inherits all read permissions.
const WRITE_TOOLS = new Set<string>([
  // e.g. "create_item", "delete_item"
]);

/** Returns true if any of the caller's Entra app roles grants access to toolName. */
export function hasPermission(roles: string[], toolName: string): boolean {
  if (!Array.isArray(roles) || roles.length === 0) return false;
  if (roles.includes(ROLES.WRITE)) return READ_TOOLS.has(toolName) || WRITE_TOOLS.has(toolName);
  if (roles.includes(ROLES.READ))  return READ_TOOLS.has(toolName);
  return false;
}

/** Returns the minimum role required to call toolName (used in error messages). */
export function requiredRoleFor(toolName: string): string {
  if (WRITE_TOOLS.has(toolName)) return ROLES.WRITE;
  if (READ_TOOLS.has(toolName))  return ROLES.READ;
  return ROLES.WRITE;
}

/** Returns all valid Entra app role names defined in this file. */
export function getValidRoles(): string[] {
  return [ROLES.READ, ROLES.WRITE];
}
