/* global Stripe */

import {
  ARIA,
  BADGE_STATE,
  CONSOLE,
  CSS_CLASS,
  LOG,
  STRIPE,
  STRIPE_API_VERSION_OPTION,
  STRIPE_API_VERSION_REFUSED_PATTERN,
  TEXT,
} from "../constants.js";
import { dom } from "./dom.js";
import { state } from "./state.js";
import { log, setBadge } from "./logging.js";
import {
  discoverRuntimeConfig,
  getCartMoney,
  getStripePaymentMethod,
  isCompleteBillingAddress,
  isGuestCheckout,
  renderCartSummary,
  shouldCollectShipping,
} from "./cart.js";
import {
  getShippingMethods,
  handleShippingAddressChange,
  handleShippingRateChange,
  previewWalletAmount,
  setAvailableShippingMethods,
} from "./shipping.js";
import { handleConfirm } from "./payment.js";
import {
  hasMountedWallets,
  updateWalletAmount,
  WALLET_GROUP_DEFINITIONS,
} from "./wallet-groups.js";

/**
 * Build the fields the wallets are asked for. A guest is always asked for the
 * email and billing address, so they replace any an earlier attempt left on the
 * cart; a customer keeps the account's.
 * @returns {Object} Express Checkout Element options.
 */
export const getExpressCheckoutOptions = () => {
  const collectShipping = shouldCollectShipping();
  const guest = isGuestCheckout();
  const options = {
    billingAddressRequired: guest || !isCompleteBillingAddress(),
    emailRequired: guest || !state.cart?.email,
    phoneNumberRequired: collectShipping,
    shippingAddressRequired: collectShipping,
  };

  if (collectShipping) {
    options.shippingRates = setAvailableShippingMethods(getShippingMethods());
  } else {
    setAvailableShippingMethods([]);
  }
  return options;
};

export function getConfigurationKey() {
  const options = getExpressCheckoutOptions();
  return JSON.stringify({
    billingAddressRequired: options.billingAddressRequired,
    cartId: state.cart?.id,
    emailRequired: options.emailRequired,
    phoneNumberRequired: options.phoneNumberRequired,
    shippingAddressRequired: options.shippingAddressRequired,
  });
}

/**
 * Load Stripe.js init payload from App Builder `GET {base}/init-params`.
 * Requires `publishableKey`. Optional `options`, `appInfo`, and
 * `elementsOptions` are applied when mounting deferred ECE (mode payment).
 * A Payment Element `clientSecret` from this payload is not used.
 *
 * @returns {Promise<{ publishableKey: string, options?: object, appInfo?: object, elementsOptions?: object }>}
 */
export async function fetchInitParams() {
  const response = await fetch(state.runtimeConfig.getInitParamsUrl);
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.publishableKey) {
    throw new Error(TEXT.initializationFailed);
  }
  return data;
}

export const destroyExpressCheckout = () => {
  state.walletGroups.forEach((group) => {
    try {
      group.element.destroy();
    } catch (error) {
      console.warn(CONSOLE.destroyExpressCheckoutFailed, error);
    }
  });
  state.activeElements = null;
  state.configurationKey = null;
  state.currentAmount = null;
  state.currentCurrency = null;
  state.currentShippingRates = [];
  state.elementLoadFailed = false;
  state.initParams = null;
  state.pendingShippingMethod = null;
  state.shippingMethodsByRateId = new Map();
  state.stripe = null;
  state.walletGroups = [];
  state.walletReauthorizationRequired = false;
  state.walletShippingAddressPersisted = false;
};

/**
 * Dim or restore the wallet containers while the elements load.
 * @param {boolean} loading Whether the elements are loading.
 */
const setWalletsLoading = (loading) => {
  [dom.wallet, dom.paypalWallet].forEach((container) =>
    container.classList.toggle(CSS_CLASS.OPACITY_25, loading)
  );
};

export const hideExpressCheckout = (message = null) => {
  dom.expressCheckoutSection.classList.add(CSS_CLASS.HIDDEN);
  setWalletsLoading(false);
  if (message) {
    setBadge(dom.paymentStatus, message, BADGE_STATE.ERROR);
  }
};

export const showExpressCheckout = () => {
  if (state.elementLoadFailed) {
    return;
  }
  dom.expressCheckoutSection.classList.remove(CSS_CLASS.HIDDEN);
  setWalletsLoading(false);
  setBadge(dom.paymentStatus, TEXT.ready, BADGE_STATE.SUCCESS);
};

/**
 * Show the section when at least one wallet group offers a wallet. Hide it with
 * the "no wallet" message once every group has reported and none offers one.
 */
const syncWalletAvailability = () => {
  if (state.walletGroups.some((group) => group.available)) {
    showExpressCheckout();
    return;
  }
  if (state.walletGroups.every((group) => group.reported)) {
    log(LOG.walletUnavailable, { reason: TEXT.walletUnavailable });
    hideExpressCheckout(TEXT.walletUnavailable);
  }
};

/**
 * Record what a wallet group reported and show or hide its container.
 * @param {Object} group Mounted wallet group.
 * @param {boolean} available Whether the group offers at least one wallet.
 */
const setGroupAvailability = (group, available) => {
  group.reported = true;
  group.available = available;
  group.container.hidden = !available;
  syncWalletAvailability();
};

export function setCheckoutBlocked(blocked) {
  dom.blocker.hidden = !blocked;
  document.body.setAttribute(ARIA.BUSY, String(blocked));
}

export function handleModalDismissed() {
  const wasOpen = state.modalOpen || !dom.blocker.hidden;
  state.modalOpen = false;
  if (!state.confirmationInProgress) {
    setCheckoutBlocked(false);
    if (wasOpen) {
      log(LOG.walletDismissed);
    }
    synchronizeExpressCheckout();
  }
}

/**
 * Register the wallet events of one group. The group's Elements instance
 * becomes the active one on click and confirm, so the payment is submitted
 * from the element the shopper used.
 * @param {Object} group Mounted wallet group.
 */
const registerExpressCheckoutHandlers = (group) => {
  const { element } = group;
  element.on(STRIPE.EVENT.CLICK, (event) => {
    state.activeElements = group.elements;
    state.modalOpen = true;
    state.walletReauthorizationRequired = false;
    setCheckoutBlocked(true);
    const rates = state.currentShippingRates;
    const resolveClick = () => {
      log(LOG.walletClicked, {
        cartId: state.cartId,
        amount: state.currentAmount,
        currency: state.currentCurrency,
        expressPaymentType: event.expressPaymentType,
      });
      event.resolve({ shippingRates: rates });
    };
    if (!shouldCollectShipping() || !rates[0]) {
      resolveClick();
      return;
    }
    previewWalletAmount(rates[0])
      .then(resolveClick)
      .catch((error) => {
        console.warn(CONSOLE.previewWalletAmountFailed, error);
        resolveClick();
      });
  });
  element.on(STRIPE.EVENT.CONFIRM, (event) => {
    state.activeElements = group.elements;
    return handleConfirm(event);
  });
  element.on(STRIPE.EVENT.SHIPPING_ADDRESS_CHANGE, handleShippingAddressChange);
  element.on(STRIPE.EVENT.SHIPPING_RATE_CHANGE, handleShippingRateChange);
  element.on(STRIPE.EVENT.CANCEL, handleModalDismissed);
  element.on(STRIPE.EVENT.ESCAPE, handleModalDismissed);
  element.on(STRIPE.EVENT.LOAD_ERROR, (event) => {
    console.warn(CONSOLE.expressCheckoutLoadFailed, event.error);
    group.loadFailed = true;
    log(LOG.walletLoadError, {
      group: group.key,
      message: event.error?.message,
      type: event.error?.type,
      code: event.error?.code,
    });
    handleModalDismissed();
    setGroupAvailability(group, false);
    if (state.walletGroups.every((candidate) => candidate.loadFailed)) {
      state.elementLoadFailed = true;
      hideExpressCheckout();
    }
  });
  element.on(STRIPE.EVENT.READY, (event) => {
    if (event.availablePaymentMethods) {
      log(LOG.walletReady, {
        group: group.key,
        availablePaymentMethods: event.availablePaymentMethods,
      });
    }
    setGroupAvailability(group, Boolean(event.availablePaymentMethods));
  });
  element.on(STRIPE.EVENT.AVAILABLE_PAYMENT_METHODS_CHANGE, (event) => {
    if (event.paymentMethods) {
      log(LOG.walletPaymentMethodsChanged, {
        group: group.key,
        paymentMethods: event.paymentMethods,
      });
    }
    setGroupAvailability(group, Boolean(event.paymentMethods));
  });
};

/**
 * Create the Stripe instance from the init-params options. Newer Stripe.js
 * releases refuse an `apiVersion` option and throw a VersionError; in that case
 * the instance is created without it so the release uses its own API version.
 * @param {string} publishableKey Stripe publishable key.
 * @param {Object} [options] Stripe.js options from init-params.
 * @returns {Object} Stripe instance.
 */
function createStripe(publishableKey, options) {
  try {
    return Stripe(publishableKey, options);
  } catch (error) {
    if (
      !options?.[STRIPE_API_VERSION_OPTION] ||
      !STRIPE_API_VERSION_REFUSED_PATTERN.test(error?.message || "")
    ) {
      throw error;
    }
    const releaseOptions = { ...options };
    delete releaseOptions[STRIPE_API_VERSION_OPTION];
    return Stripe(publishableKey, releaseOptions);
  }
}

export async function mountExpressCheckout() {
  if (!state.cart || !getStripePaymentMethod()) {
    hideExpressCheckout(TEXT.stripeMissing);
    return;
  }

  destroyExpressCheckout();
  setWalletsLoading(true);
  dom.expressCheckoutSection.classList.remove(CSS_CLASS.HIDDEN);
  setBadge(dom.paymentStatus, TEXT.loading, BADGE_STATE.LOADING);

  try {
    state.runtimeConfig = discoverRuntimeConfig();
    state.initParams = await fetchInitParams();
    state.stripe = createStripe(
      state.initParams.publishableKey,
      state.initParams.options
    );
    if (state.initParams.appInfo) {
      state.stripe.registerAppInfo(state.initParams.appInfo);
    }

    const money = getCartMoney();
    const elementsOptions = {
      mode: STRIPE.ELEMENTS_MODE,
      amount: money.amount,
      currency: money.currency,
      ...(state.initParams.elementsOptions?.captureMethod
        ? {
            captureMethod: state.initParams.elementsOptions.captureMethod,
          }
        : {}),
      ...(state.initParams.elementsOptions?.paymentMethodOptions
        ? {
            paymentMethodOptions:
              state.initParams.elementsOptions.paymentMethodOptions,
          }
        : {}),
    };
    state.currentAmount = money.amount;
    state.currentCurrency = money.currency;
    const options = getExpressCheckoutOptions();
    // Stripe allows one Express Checkout Element per Elements instance.
    state.walletGroups = WALLET_GROUP_DEFINITIONS.map((definition) => {
      const elements = state.stripe.elements(elementsOptions);
      return {
        key: definition.key,
        container: document.querySelector(definition.selector),
        elements,
        element: elements.create(
          STRIPE.ELEMENT_TYPE,
          definition.getOptions(options)
        ),
        available: false,
        loadFailed: false,
        reported: false,
      };
    });
    state.walletGroups.forEach((group) => {
      registerExpressCheckoutHandlers(group);
      group.element.mount(group.container);
    });
    state.configurationKey = getConfigurationKey();
    renderCartSummary();
    log(LOG.stripeMounted, elementsOptions);
  } catch (error) {
    console.warn(TEXT.initializationFailed, error);
    hideExpressCheckout(TEXT.initializationFailed);
    log(LOG.stripeInitializationError, { message: error.message });
  }
}

export async function synchronizeExpressCheckout() {
  if (state.modalOpen || state.confirmationInProgress) {
    return;
  }
  if (!state.cart || !getStripePaymentMethod()) {
    destroyExpressCheckout();
    hideExpressCheckout();
    return;
  }
  if (!hasMountedWallets()) {
    await mountExpressCheckout();
    return;
  }

  const configurationKey = getConfigurationKey();
  const money = getCartMoney();
  if (
    configurationKey !== state.configurationKey ||
    money.currency !== state.currentCurrency
  ) {
    await mountExpressCheckout();
  } else if (money.amount !== state.currentAmount) {
    await updateWalletAmount(money.amount);
  }
}
