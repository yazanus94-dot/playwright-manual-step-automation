const NODE_ENV = process.env.NODE_ENV;

declare global {
  interface Window {
    gtag: (command: string, ...args: any[]) => void;
    __CYBORG_TESTS_ANALYTICS_ENABLED__?: boolean;
  }
}

const isAnalyticsEnabled = () => {
  return typeof window !== 'undefined' && window.__CYBORG_TESTS_ANALYTICS_ENABLED__ !== false;
};

export const trackEvent = (eventName: string, eventParams?: Record<string, any>) => {
  if (NODE_ENV === 'development') return;
  if (isAnalyticsEnabled() && window.gtag) {
    window.gtag('event', eventName, eventParams);
  }
};
