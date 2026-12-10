// Shared mutable state for the standalone storefront. Modules import this
// single object and mutate its properties in place so every module observes
// the same live values.
export const state = {
  activeConfirmation: null,
  // Elements instance of the wallet the shopper clicked; it submits the payment.
  activeElements: null,
  cart: null,
  cartId: null,
  configurationKey: null,
  confirmationInProgress: false,
  countryRegions: new Map(),
  connected: false,
  connectedCommerceUrl: null,
  currentAmount: null,
  currentCurrency: null,
  currentShippingRates: [],
  elementLoadFailed: false,
  initParams: null,
  modalOpen: false,
  pendingShippingMethod: null,
  // Promise of the store's phone setting, read once per cart session.
  phoneRequired: null,
  regionOptions: null,
  runtimeConfig: null,
  selectedRegion: null,
  shippingMethodsByRateId: new Map(),
  stripe: null,
  // Mounted wallet groups: { key, container, elements, element, available, loadFailed }.
  walletGroups: [],
  walletReauthorizationRequired: false,
  walletShippingAddressPersisted: false,
};
