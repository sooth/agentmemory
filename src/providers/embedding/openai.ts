import type { EmbeddingProvider } from "../../types.js";
import { getEnvVar } from "../../config.js";

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly name = "openai";
  readonly dimensions: number;
  private apiKey: string;
  private apiUrl: string;
  private model: string;

  constructor(apiKey?: string) {
    const baseUrl = getEnvVar("OPENAI_EMBEDDING_BASE_URL") || "https://api.openai.com/v1";
    this.apiUrl = `${baseUrl}/embeddings`;
    this.model = getEnvVar("OPENAI_EMBEDDING_MODEL") || "text-embedding-3-small";
    this.dimensions = parseInt(getEnvVar("OPENAI_EMBEDDING_DIMENSIONS") || "1536", 10);
    const resolvedKey = apiKey || getEnvVar("OPENAI_API_KEY") || "";
    if (!resolvedKey) throw new Error("OPENAI_API_KEY is required");
    this.apiKey = resolvedKey;
  }

  async embed(text: string): Promise<Float32Array> {
    const [result] = await this.embedBatch([text]);
    return result;
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.apiKey) {
      headers["Authorization"] = `Bearer ${this.apiKey}`;
    }

    const response = await fetch(this.apiUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: this.model,
        input: texts,
      }),
    });

    if (!response.ok) {
      const err = await response.text();
      throw new Error(`OpenAI embedding failed (${response.status}): ${err}`);
    }

    const data = (await response.json()) as {
      data: Array<{ embedding: number[] }>;
    };

    return data.data.map((d) => new Float32Array(d.embedding));
  }
}
