/**
 * Where host tools get credentials (design 05, "Credentials"): `ToolContext.secrets`. Back it
 * with environment variables, a vault or a KMS. The framework redacts every value it returns
 * from then on: from what the model sees, from stored tool results and from outgoing messages.
 */
export interface SecretResolver {
  /** The secret's value. Throws, naming the secret and never a value, when it isn't configured. */
  get(name: string): Promise<string>;
}
