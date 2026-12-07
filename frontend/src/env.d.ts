/// <reference types="vite/client" />

declare global {
  interface Window {
    __CAMPUS_TEST_DEMO__?: boolean;
    __CAMPUS_TEST_ROUTE__?: string;
    __CAMPUS_UI_TEST_IMAGES__?: Record<string, string>;
    __contractApi?: unknown;
  }
}

export {};
