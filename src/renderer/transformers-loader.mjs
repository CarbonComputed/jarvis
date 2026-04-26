import * as transformers from './voice-assets/transformers.bundle.mjs';
window.transformers = transformers;
window.dispatchEvent(new Event('transformers-ready'));
