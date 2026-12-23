import type * as vscode from 'vscode';

const API_KEY_PREFIX = 'smartChatTitle.apiKey.';
const LS_CSRF_KEY = 'smartChatTitle.lsCsrfToken';

export class SecretStore {
  private readonly cachedSecrets = new Set<string>();

  constructor(private readonly secrets: vscode.SecretStorage) {}

  async getApiKey(profileId: string): Promise<string | undefined> {
    const value = await this.secrets.get(`${API_KEY_PREFIX}${profileId}`);
    if (value) {
      this.cachedSecrets.add(value);
    }
    return value;
  }

  async setApiKey(profileId: string, apiKey: string): Promise<void> {
    const trimmed = apiKey.trim();
    if (!trimmed) {
      await this.secrets.delete(`${API_KEY_PREFIX}${profileId}`);
      return;
    }
    this.cachedSecrets.add(trimmed);
    await this.secrets.store(`${API_KEY_PREFIX}${profileId}`, trimmed);
  }

  async deleteApiKey(profileId: string): Promise<void> {
    await this.secrets.delete(`${API_KEY_PREFIX}${profileId}`);
  }

  async hasApiKey(profileId: string): Promise<boolean> {
    const value = await this.getApiKey(profileId);
    return Boolean(value?.trim());
  }

  async getLsCsrfToken(): Promise<string | undefined> {
    const value = await this.secrets.get(LS_CSRF_KEY);
    if (value) {
      this.cachedSecrets.add(value);
    }
    return value;
  }

  async setLsCsrfToken(token: string): Promise<void> {
    const trimmed = token.trim();
    if (!trimmed) {
      await this.secrets.delete(LS_CSRF_KEY);
      return;
    }
    this.cachedSecrets.add(trimmed);
    await this.secrets.store(LS_CSRF_KEY, trimmed);
  }

  redact(text: string): string {
    let result = text;
    for (const secret of this.cachedSecrets) {
      if (secret.length >= 6) {
        result = result.split(secret).join('***');
      }
    }
    return result.replace(/(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi, '$1***');
  }
}
