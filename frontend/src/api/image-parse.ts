import { apiGet, apiPost, apiPatch, apiDelete, getCsrfToken, CSRF_HEADER } from './client';
import { API_BASE_URL } from '@/lib/constants';
import type { ApiResponse } from '@/types/api';

// Types matching backend schemas
export type ParsedContentType = 'list' | 'recipe' | 'calendar_event' | 'mixed' | 'unknown';
export type ImageParseStatus = 'uploading' | 'processing' | 'review' | 'confirmed' | 'cancelled' | 'failed';
export type ProcessingStage = 'queued' | 'vlm_started' | 'vlm_done' | 'llm_started' | 'llm_done' | null;
export type ExtractionMode = 'accurate' | 'thorough';

export interface ParsedListItem {
  content: string;
  isChecked?: boolean;
  dueDate?: string;
  confidence: number;
}

export interface ParsedListContent {
  title?: string;
  items: ParsedListItem[];
  suggestedListType: 'checklist' | 'reminder' | 'notes';
}

export interface ParsedRecipeIngredient {
  name: string;
  quantity?: number;
  unit?: string;
  notes?: string;
  confidence: number;
  /** The line as read from the photo, when the fields above were parsed out of it. */
  text?: string;
}

export interface ParsedRecipeContent {
  title: string;
  description?: string;
  instructions: string[];
  prepTimeMinutes?: number;
  cookTimeMinutes?: number;
  servings?: number;
  imageUrl?: string;
  ingredients: ParsedRecipeIngredient[];
}

export interface ParsedCalendarEvent {
  title: string;
  description?: string;
  location?: string;
  startTime?: string;
  endTime?: string;
  allDay?: boolean;
  recurrenceHint?: string;
  confidence: number;
}

export interface ParsedCalendarContent {
  events: ParsedCalendarEvent[];
}

export type ParsedContent =
  | { type: 'list'; data: ParsedListContent }
  | { type: 'recipe'; data: ParsedRecipeContent }
  | { type: 'calendar_event'; data: ParsedCalendarContent }
  | { type: 'mixed'; data: unknown }
  | { type: 'unknown'; data: { rawText: string } };

export interface ImageParseSession {
  id: string;
  householdId: string;
  userId: string;
  status: ImageParseStatus;
  processingStage: ProcessingStage;
  extractionMode: ExtractionMode;
  detectedType: ParsedContentType | null;
  selectedType: ParsedContentType | null;
  confidence: string | null;
  rawText: string | null;  // Raw text extracted by VLM
  parsedContent: ParsedContent | null;
  parseWarnings: string[];
  hasImage: boolean;
  createdAt: string;
  /** Vestigial: no longer written, and nothing ever enforced it. */
  expiresAt?: string | null;
}

export interface AIStatus {
  available: boolean;
  name: string;
  model?: string;
  gpuAccelerated?: boolean;
  expectedProcessingMs?: number;
  error?: string;
}

// API functions
export const imageParseApi = {
  /**
   * Get AI service status
   */
  getStatus: () =>
    apiGet<AIStatus>('/image-parse/status'),

  /**
   * Upload an image and start a parsing session
   */
  uploadImage: async (
    file: File,
    targetType?: ParsedContentType,
    onProgress?: (progress: number) => void,
    extractionMode: ExtractionMode = 'accurate',
    /** The photographing session this page belongs to, and what it is called. */
    batch?: { batchId?: string; label?: string }
  ): Promise<{ sessionId: string; status: string }> => {
    const formData = new FormData();
    // Every field goes in BEFORE the file. The server reads them from the
    // streamed multipart via request.file(), which only exposes what was
    // parsed ahead of the file part — anything appended after it silently
    // never arrives. A batch id sent that way produced a photographing
    // session with nothing in it.
    if (targetType) {
      formData.append('targetType', targetType);
    }
    formData.append('extractionMode', extractionMode);
    if (batch?.batchId) formData.append('batchId', batch.batchId);
    if (batch?.label) formData.append('label', batch.label);
    formData.append('file', file);

    const url = `${API_BASE_URL}/image-parse/upload`;
    const csrfToken = await getCsrfToken();

    if (onProgress) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();

        xhr.upload.addEventListener('progress', (e) => {
          if (e.lengthComputable) {
            onProgress(Math.round((e.loaded / e.total) * 100));
          }
        });

        xhr.addEventListener('load', () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            const data = JSON.parse(xhr.responseText) as ApiResponse<{ sessionId: string; status: string }>;
            if (data.success && data.data) {
              resolve(data.data);
            } else {
              reject(new Error('Upload failed'));
            }
          } else {
            reject(new Error(`Upload failed: ${xhr.status}`));
          }
        });

        xhr.addEventListener('error', () => {
          reject(new Error('Upload failed'));
        });

        xhr.open('POST', url);
        xhr.withCredentials = true;
        if (csrfToken) xhr.setRequestHeader(CSRF_HEADER, csrfToken);
        xhr.send(formData);
      });
    }

    const response = await fetch(url, {
      method: 'POST',
      credentials: 'include',
      body: formData,
      headers: csrfToken ? { [CSRF_HEADER]: csrfToken } : undefined,
    });

    const data = await response.json();
    if (!data.success) {
      throw new Error(data.error?.message || 'Upload failed');
    }

    return data.data;
  },

  /**
   * Get session status and parsed content
   */
  getSession: (sessionId: string) =>
    apiGet<{ session: ImageParseSession }>(`/image-parse/${sessionId}`),

  /**
   * Reprocess session with AI
   */
  reprocess: (sessionId: string) =>
    apiPost<{ status: string }>(`/image-parse/${sessionId}/reprocess`),

  /**
   * Update the selected content type
   */
  updateType: (sessionId: string, type: ParsedContentType) =>
    apiPatch<{ session: ImageParseSession }>(`/image-parse/${sessionId}/type`, { type }),

  /**
   * Update parsed content (list)
   */
  updateListContent: (
    sessionId: string,
    content: {
      title?: string;
      items: Array<{ content: string; isChecked?: boolean; dueDate?: string }>;
      listType?: 'checklist' | 'reminder' | 'notes';
    }
  ) => apiPatch<{ session: ImageParseSession }>(`/image-parse/${sessionId}/content`, content),

  /**
   * Update parsed content (recipe)
   */
  updateRecipeContent: (
    sessionId: string,
    content: {
      title?: string;
      description?: string;
      instructions?: string[];
      prepTimeMinutes?: number | null;
      cookTimeMinutes?: number | null;
      servings?: number | null;
      ingredients?: Array<{
        name: string;
        quantity?: number | null;
        unit?: string | null;
        notes?: string | null;
      }>;
    }
  ) => apiPatch<{ session: ImageParseSession }>(`/image-parse/${sessionId}/content`, content),

  /**
   * Update parsed content (calendar)
   */
  updateCalendarContent: (
    sessionId: string,
    content: {
      events: Array<{
        title: string;
        description?: string | null;
        location?: string | null;
        startTime?: string | null;
        endTime?: string | null;
        allDay?: boolean;
      }>;
    }
  ) => apiPatch<{ session: ImageParseSession }>(`/image-parse/${sessionId}/content`, content),

  /**
   * Confirm session and create entities
   */
  confirm: (
    sessionId: string,
    options?: {
      listId?: string;
      listName?: string;
      listType?: 'checklist' | 'reminder' | 'notes';
      recipeOverrides?: {
        title?: string;
        description?: string;
        prepTimeMinutes?: number | null;
        cookTimeMinutes?: number | null;
        servings?: number | null;
      };
      calendarId?: string;
    }
  ) => apiPost<{ type: string; createdIds: string[] }>(`/image-parse/${sessionId}/confirm`, options),

  /**
   * Cancel session
   */
  cancel: (sessionId: string) =>
    apiDelete<{ message: string }>(`/image-parse/${sessionId}`),

  /**
   * Get batch status for multiple sessions
   */
  getBatchStatus: (sessionIds: string[]) =>
    apiPost<{
      sessions: ImageParseSession[];
      summary: {
        total: number;
        completed: number;
        processing: number;
        failed: number;
        allDone: boolean;
      };
    }>('/image-parse/batch-status', { sessionIds }),

  /** Photographing sessions you can walk away from and come back to. */
  createBatch: (name?: string) =>
    apiPost<{ batch: ImportBatch }>('/image-parse/batches', name ? { name } : {}),

  listBatches: (status: 'open' | 'closed' = 'open') =>
    apiGet<{ batches: ImportBatchSummary[] }>('/image-parse/batches', { params: { status } }),

  getBatch: (batchId: string) =>
    apiGet<{ batch: ImportBatch; scans: BatchScan[] }>(`/image-parse/batches/${batchId}`),

  closeBatch: (batchId: string) =>
    apiPatch<{ batch: ImportBatch }>(`/image-parse/batches/${batchId}`, { status: 'closed' }),

  /** The batch as recipes: pages sharing a name joined in capture order. */
  composeBatch: (batchId: string) =>
    apiGet<{
      recipes: Array<{ label: string; sessionIds: string[]; pageCount: number; text: string }>;
      unread: number;
    }>(`/image-parse/batches/${batchId}/compose`),

  renameScan: (sessionId: string, label: string) =>
    apiPatch<{ scan: { id: string; label: string | null } }>(
      `/image-parse/${sessionId}/label`,
      { label }
    ),
};

export interface ImportBatch {
  id: string;
  name: string | null;
  status: 'open' | 'closed';
  createdAt: string;
  updatedAt: string;
}

/** A batch with its progress counted from the scans themselves. */
export interface ImportBatchSummary extends ImportBatch {
  total: number;
  ready: number;
  working: number;
  failed: number;
}

export interface BatchScan {
  id: string;
  status: ImageParseStatus;
  processingStage: string | null;
  detectedType: string | null;
  parseWarnings: string[] | null;
  consumedByRecipeId: string | null;
  label: string | null;
  createdAt: string;
}
