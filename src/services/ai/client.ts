import Anthropic from '@anthropic-ai/sdk';
import { config } from '../../config.js';

/**
 * Singleton Anthropic client.
 *
 * Reads API key from centralised config. The SDK handles all
 * Anthropic-specific headers (`x-api-key`, `anthropic-version`)
 * and endpoints (`/v1/messages`) automatically.
 */
export const anthropic = new Anthropic({
    apiKey: config.AI_API_KEY ?? '',
});

export const AI_MODEL = config.AI_MODEL;
export const AI_MAX_TOKENS = config.AI_MAX_TOKENS;
