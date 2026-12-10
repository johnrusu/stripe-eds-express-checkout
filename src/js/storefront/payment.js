import {
  BADGE_STATE,
  CONSOLE,
  HTTP,
  LOG,
  PLACE_ORDER,
  SEPARATOR,
  SET_BILLING_ADDRESS,
  SET_GUEST_EMAIL,
  SET_PAAS_PAYMENT_METHOD,
  SET_PAYMENT_METHOD,
  STRIPE,
  STRIPE_PAYMENT_METHOD_CODE,
  STRIPE_PAYMENT_STATUS,
  SUPPORTED_PAYMENT_STATUSES,
  TEXT,
} from "../constants.js";
import { notifyError, notifySuccess, notifyWarning } from "../notifications.js";
import { dom } from "./dom.js";
import { state } from "./state.js";
import { log, setBadge } from "./logging.js";
import { commerceGraphql, getCommerceHeaders, getConfig } from "./config.js";
import { persistCartId } from "./session.js";
import {
  cartNeedsWalletAddresses,
  getCartMoney,
  getShippingAddress,
  isCompleteBillingAddress,
  isCompleteCommerceAddress,
  isGuestCheckout,
  refreshCart,
  showOrderSuccess,
} from "./cart.js";
import { setShippingAddress, setShippingMethod } from "./shipping.js";
import {
  firstCompleteWallet,
  isCompleteWalletAddress,
  toCommerceAddress,
  toWalletAddress,
} from "./wallet-address.js";
import { destroyExpressCheckout, setCheckoutBlocked } from "./express-checkout.js";
import {
  findWalletAddressMissingRegion,
  showRegionPicker,
} from "./regions.js";
import { getTypedPhone, isPhoneRequired, showPhoneField } from "./phone.js";
import {
  getFormBillingPhone,
  getFormBillingWallet,
  showBillingForm,
} from "./billing-form.js";
import { updateWalletAmount } from "./wallet-groups.js";

/**
 * Confirm events Stripe no longer accepts `paymentFailed()` for: their payment
 * was submitted (a Confirmation Token exists), or they were already reported as
 * failed. Stripe allows one `paymentFailed()` call per confirm event, and none
 * after the payment was submitted.
 * @type {WeakSet<Object>}
 */
const settledConfirmEvents = new WeakSet();

/**
 * Read the phone known for this attempt when the wallet gave none: typed by the
 * shopper in the phone field, or already on the cart.
 * @returns {string}
 */
const getKnownPhone = () =>
  getTypedPhone() ||
  getFormBillingPhone() ||
  getShippingAddress()?.telephone ||
  state.cart?.billing_address?.telephone ||
  "";

/**
 * Whether the confirmation must stop because no billing address can be found:
 * not from the wallet, the cart, a shipping address, or the billing form. This
 * happens for a virtual product whose wallet gives no billing address. Nothing
 * is written to the cart before this check.
 * @param {Object} event Wallet confirm event.
 * @returns {boolean}
 */
const isBillingMissing = (event) =>
  !isCompleteBillingAddress() &&
  !isCompleteWalletAddress(toWalletAddress(event.billingDetails)) &&
  !isCompleteWalletAddress(toWalletAddress(event.shippingAddress)) &&
  !isCompleteCommerceAddress(getShippingAddress()) &&
  !getFormBillingWallet();

/**
 * Whether the confirmation must stop because no phone is known and the store
 * requires one. Only checked when wallet addresses are about to be written to
 * the cart; nothing is written before this check.
 * @param {Object} event Wallet confirm event.
 * @returns {Promise<boolean>}
 */
const isPhoneMissing = async (event) => {
  if (
    !cartNeedsWalletAddresses() ||
    event.billingDetails?.phone ||
    toWalletAddress(event.shippingAddress)?.phone ||
    getKnownPhone()
  ) {
    return false;
  }
  return isPhoneRequired();
};

function toStripeBillingDetails(event) {
  if (event.billingDetails) {
    const formBilling = getFormBillingWallet();
    const billingWallet = firstCompleteWallet(
      toWalletAddress(event.billingDetails),
      formBilling
    );
    return {
      name: event.billingDetails.name || formBilling?.name,
      email: event.billingDetails.email || state.cart?.email,
      phone: event.billingDetails.phone || getKnownPhone() || undefined,
      ...(billingWallet ? { address: billingWallet.address } : {}),
    };
  }

  const address = state.cart?.billing_address;
  if (!address) {
    return null;
  }
  return {
    name: TEXT.fullName(address.firstname, address.lastname),
    email: state.cart?.email || undefined,
    phone: address.telephone || undefined,
    address: {
      line1: address.street?.[0] || "",
      line2: address.street?.[1] || undefined,
      city: address.city || "",
      state: address.region?.code || undefined,
      country: address.country?.code || "",
      postal_code: address.postcode || "",
    },
  };
}

function getCartCustomerName() {
  const address = state.cart?.billing_address || getShippingAddress();
  return TEXT.fullName(address?.firstname, address?.lastname);
}

async function persistBillingAddress(walletAddress, phone) {
  await commerceGraphql(SET_BILLING_ADDRESS, {
    cartId: state.cartId,
    billingAddress: {
      address: toCommerceAddress(walletAddress, phone),
    },
  });
}

/**
 * Write the wallet's email, addresses and shipping method to the cart. What the
 * wallet gives replaces what an earlier attempt left on the cart; a customer
 * keeps the account email.
 * @param {Object} event Wallet confirm event.
 * @param {{shipping?: Object, billing?: Object}} [extraWallets] Addresses from
 *   the Confirmation Token, used before the event's.
 * @returns {Promise<Object|null>} The refreshed cart.
 */
const synchronizeWalletDetails = async (event, extraWallets = {}) => {
  const billingDetails = event.billingDetails;
  if (isGuestCheckout()) {
    const email = billingDetails?.email;
    if (!email && !state.cart?.email) {
      throw new Error(TEXT.guestEmailRequired);
    }
    if (email && email !== state.cart?.email) {
      await commerceGraphql(SET_GUEST_EMAIL, {
        cartId: state.cartId,
        email,
      });
    }
  }

  const isVirtualCart = Boolean(state.cart?.is_virtual);
  const walletShipping = firstCompleteWallet(
    extraWallets.shipping,
    toWalletAddress(event.shippingAddress)
  );
  const walletBilling = firstCompleteWallet(
    extraWallets.billing,
    toWalletAddress(billingDetails),
    getFormBillingWallet()
  );
  // The billing address stands in for shipping only on a physical cart that has
  // no shipping address yet; a virtual cart takes no shipping address.
  const shippingWallet =
    walletShipping ||
    (!isVirtualCart && !isCompleteCommerceAddress(getShippingAddress())
      ? walletBilling
      : null);
  const phone =
    billingDetails?.phone ||
    shippingWallet?.phone ||
    walletBilling?.phone ||
    getKnownPhone();

  if (!isVirtualCart && shippingWallet) {
    await setShippingAddress(shippingWallet, phone);
  }

  const selectedMethod =
    state.shippingMethodsByRateId.get(event.shippingRate?.id) ||
    state.pendingShippingMethod;
  if (
    selectedMethod &&
    (state.walletShippingAddressPersisted ||
      isCompleteCommerceAddress(getShippingAddress()))
  ) {
    await setShippingMethod(selectedMethod);
  }

  if (walletBilling) {
    // Replaces a billing address an earlier attempt left on the cart.
    await persistBillingAddress(walletBilling, phone);
  } else if (!isCompleteBillingAddress()) {
    if (shippingWallet) {
      await persistBillingAddress(shippingWallet, phone);
    } else if (
      state.walletShippingAddressPersisted ||
      isCompleteCommerceAddress(getShippingAddress())
    ) {
      await commerceGraphql(SET_BILLING_ADDRESS, {
        cartId: state.cartId,
        billingAddress: { same_as_shipping: true },
      });
    }
  }

  return refreshCart({ synchronizeElement: false });
};

/**
 * Create a PaymentIntent through App Builder `POST {base}/payment-intent`.
 * Sends `confirmationTokenId` (Confirmation Token). Expects `client_secret`.
 * App Builder creates an unconfirmed PaymentIntent from the cart; it does not
 * confirm with the token. This client confirms via `confirmPayment`.
 *
 * @param {string} confirmationTokenId
 * @returns {Promise<{ client_secret: string, id?: string, status?: string, return_url?: string }>}
 */
async function createPaymentIntent(confirmationTokenId) {
  const config = getConfig();
  const response = await fetch(state.runtimeConfig.createPaymentIntentUrl, {
    method: HTTP.METHOD_POST,
    headers: getCommerceHeaders(),
    body: JSON.stringify({
      cartId: state.cartId,
      cartFullName: getCartCustomerName(),
      confirmationTokenId,
      storeCode: config.storeCode,
    }),
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data?.client_secret) {
    throw new Error(
      data?.error || data?.message || TEXT.paymentIntentCreateFailed
    );
  }
  return data;
}

async function persistPaymentMethod(clientSecret) {
  try {
    await commerceGraphql(SET_PAYMENT_METHOD, {
      cartId: state.cartId,
      input: {
        code: STRIPE_PAYMENT_METHOD_CODE,
        additional_data: [
          { key: STRIPE.CLIENT_SECRET_KEY, value: clientSecret },
        ],
      },
    });
  } catch (genericError) {
    log(LOG.paymentMethodGenericFallback, {
      message: genericError.message,
    });
    await commerceGraphql(SET_PAAS_PAYMENT_METHOD, {
      cartId: state.cartId,
      clientSecret,
    });
  }
}

/**
 * Report a failure to the wallet while Stripe still accepts it: before the
 * payment was submitted, and once per confirm event. After that, the page's own
 * status and notification are the only report.
 * @param {Object} event Wallet confirm event.
 * @param {string} [reason] Stripe payment failure reason.
 */
const notifyPaymentFailure = (
  event,
  reason = STRIPE.PAYMENT_FAILED_REASON.FAIL
) => {
  if (
    typeof event?.paymentFailed !== "function" ||
    settledConfirmEvents.has(event)
  ) {
    return;
  }
  settledConfirmEvents.add(event);
  event.paymentFailed({ reason });
};

/**
 * Stop the payment when the refreshed cart total differs from the amount the
 * shopper approved, and set the new total on the wallets for the next attempt.
 * @param {Object} event Wallet confirm event.
 * @returns {Promise<boolean>} False when the shopper must approve again.
 */
const syncAmountAfterWalletUpdate = async (event) => {
  const synchronizedMoney = getCartMoney();
  if (
    synchronizedMoney.currency !== state.currentCurrency ||
    synchronizedMoney.amount !== state.currentAmount
  ) {
    if (synchronizedMoney.currency === state.currentCurrency) {
      await updateWalletAmount(synchronizedMoney.amount);
    }
    state.walletReauthorizationRequired = true;
    notifyPaymentFailure(
      event,
      STRIPE.PAYMENT_FAILED_REASON.INVALID_SHIPPING_ADDRESS
    );
    setBadge(dom.paymentStatus, TEXT.ready, BADGE_STATE.SUCCESS);
    notifyWarning(TEXT.totalChanged);
    log(LOG.reauthorizationRequired, synchronizedMoney);
    return false;
  }
  return true;
};

async function placeOrder() {
  const data = await commerceGraphql(PLACE_ORDER, { cartId: state.cartId });
  const result = data?.placeOrder;
  if (result?.errors?.length) {
    throw new Error(
      result.errors.map((error) => error.message).join(SEPARATOR.SPACE)
    );
  }
  if (!result?.orderV2) {
    throw new Error(TEXT.orderMissing);
  }
  return result.orderV2;
}

async function runConfirmation(event) {
  state.confirmationInProgress = true;
  state.modalOpen = true;
  setCheckoutBlocked(true);
  setBadge(dom.paymentStatus, TEXT.loading, BADGE_STATE.LOADING);
  log(LOG.paymentStarted, {
    cartId: state.cartId,
    amount: state.currentAmount,
    currency: state.currentCurrency,
    expressPaymentType: event.expressPaymentType,
  });

  try {
    if (state.walletReauthorizationRequired) {
      notifyPaymentFailure(
        event,
        STRIPE.PAYMENT_FAILED_REASON.INVALID_SHIPPING_ADDRESS
      );
      log(LOG.reauthorizationRequired, {
        amount: state.currentAmount,
        currency: state.currentCurrency,
      });
      return false;
    }

    const missingRegion = await findWalletAddressMissingRegion(
      toWalletAddress(event.shippingAddress),
      toWalletAddress(event.billingDetails),
      getFormBillingWallet()
    );
    if (missingRegion) {
      notifyPaymentFailure(
        event,
        STRIPE.PAYMENT_FAILED_REASON.INVALID_SHIPPING_ADDRESS
      );
      showRegionPicker(missingRegion);
      log(LOG.regionRequired, { countryCode: missingRegion.countryCode });
      return false;
    }

    // The billing form also asks for the phone, so it comes before the phone field.
    if (isBillingMissing(event)) {
      notifyPaymentFailure(event);
      showBillingForm();
      log(LOG.billingRequired, { expressPaymentType: event.expressPaymentType });
      return false;
    }

    if (await isPhoneMissing(event)) {
      notifyPaymentFailure(event);
      showPhoneField();
      log(LOG.phoneRequired, { expressPaymentType: event.expressPaymentType });
      return false;
    }

    // The Confirmation Token is created before any cart write: Link stops
    // answering createConfirmationToken when it is requested about nine seconds
    // after Pay, and the cart writes can take that long.
    const submitResult = await state.activeElements.submit();
    if (submitResult?.error) {
      notifyPaymentFailure(
        event,
        STRIPE.PAYMENT_FAILED_REASON.INVALID_PAYMENT_DATA
      );
      throw submitResult.error;
    }

    const billingDetails = toStripeBillingDetails(event);
    const shippingWallet = firstCompleteWallet(
      toWalletAddress(event.shippingAddress),
      toWalletAddress(event.billingDetails)
    );
    const confirmationTokenResult = await state.stripe.createConfirmationToken({
      elements: state.activeElements,
      params: {
        ...(billingDetails
          ? { payment_method_data: { billing_details: billingDetails } }
          : {}),
        ...(isCompleteWalletAddress(shippingWallet)
          ? {
              shipping: {
                name: shippingWallet.name,
                phone:
                  event.billingDetails?.phone ||
                  shippingWallet.phone ||
                  getKnownPhone() ||
                  null,
                address: shippingWallet.address,
              },
            }
          : {}),
      },
    });
    if (
      confirmationTokenResult.error ||
      !confirmationTokenResult.confirmationToken?.id
    ) {
      notifyPaymentFailure(
        event,
        STRIPE.PAYMENT_FAILED_REASON.INVALID_PAYMENT_DATA
      );
      throw (
        confirmationTokenResult.error ||
        new Error(TEXT.confirmationTokenMissing)
      );
    }

    // The payment is submitted: Stripe refuses a later paymentFailed() for this event.
    settledConfirmEvents.add(event);
    const confirmationToken = confirmationTokenResult.confirmationToken;
    const confirmationTokenId = confirmationToken.id;
    log(LOG.confirmationTokenCreated, {
      confirmationTokenId,
      hasShipping: isCompleteWalletAddress(
        toWalletAddress(confirmationToken.shipping)
      ),
    });

    await synchronizeWalletDetails(event);
    if (!(await syncAmountAfterWalletUpdate(event))) {
      return false;
    }

    if (cartNeedsWalletAddresses()) {
      await synchronizeWalletDetails(event, {
        shipping: toWalletAddress(confirmationToken.shipping),
        billing: toWalletAddress(
          confirmationToken.payment_method_preview?.billing_details
        ),
      });
      if (!(await syncAmountAfterWalletUpdate(event))) {
        return false;
      }
    }
    if (cartNeedsWalletAddresses()) {
      log(LOG.shippingAddressError, {
        message: TEXT.walletAddressIncomplete,
        hasEventShipping: Boolean(event.shippingAddress),
        hasTokenShipping: isCompleteWalletAddress(
          toWalletAddress(confirmationToken.shipping)
        ),
      });
      throw new Error(TEXT.walletAddressIncomplete);
    }

    const paymentIntentData = await createPaymentIntent(confirmationTokenId);
    log(LOG.intentCreated, {
      paymentIntentId: paymentIntentData.id,
      status: paymentIntentData.status,
      hasClientSecret: Boolean(paymentIntentData.client_secret),
    });
    await persistPaymentMethod(paymentIntentData.client_secret);

    const confirmationResult = await state.stripe.confirmPayment({
      clientSecret: paymentIntentData.client_secret,
      confirmParams: {
        confirmation_token: confirmationTokenId,
        ...(paymentIntentData.return_url
          ? { return_url: paymentIntentData.return_url }
          : {}),
      },
      redirect: STRIPE.REDIRECT,
    });
    if (confirmationResult.error) {
      notifyPaymentFailure(event);
      throw confirmationResult.error;
    }

    if (
      confirmationResult.paymentIntent?.status &&
      !SUPPORTED_PAYMENT_STATUSES.has(confirmationResult.paymentIntent.status)
    ) {
      notifyPaymentFailure(event);
      throw new Error(
        TEXT.unexpectedPaymentStatus(confirmationResult.paymentIntent.status)
      );
    }

    const paymentIntent = confirmationResult.paymentIntent;
    log(LOG.paymentSucceeded, {
      paymentIntentId: paymentIntent?.id,
      status: paymentIntent?.status,
      amount: paymentIntent?.amount,
      currency: paymentIntent?.currency,
      captureMethod: paymentIntent?.capture_method,
      confirmationTokenId,
    });

    const order = await placeOrder();
    setBadge(dom.paymentStatus, TEXT.orderPlaced, BADGE_STATE.SUCCESS);
    showOrderSuccess(order, paymentIntent?.status);
    log(LOG.orderPlaced, {
      orderNumber: order?.number,
      orderId: order?.id,
      paymentIntentId: paymentIntent?.id,
      paymentStatus: paymentIntent?.status,
    });
    notifySuccess(
      paymentIntent?.status === STRIPE_PAYMENT_STATUS.REQUIRES_CAPTURE
        ? TEXT.paymentAuthorized
        : TEXT.paymentSuccessful
    );
    persistCartId(null);
    state.cart = null;
    destroyExpressCheckout();
    return true;
  } catch (error) {
    console.warn(CONSOLE.confirmationFailed, error);
    notifyPaymentFailure(event);
    setBadge(dom.paymentStatus, TEXT.paymentFailed, BADGE_STATE.ERROR);
    log(LOG.paymentFailed, {
      message: error?.message || TEXT.paymentFailed,
      name: error?.name,
      type: error?.type,
      code: error?.code,
      declineCode: error?.decline_code,
      paymentIntentId: error?.payment_intent?.id,
      graphqlErrors: error?.graphqlErrors,
      commerceRequestId: error?.commerceRequestId,
    });
    notifyError(error?.message || TEXT.paymentFailed);
    return false;
  } finally {
    state.confirmationInProgress = false;
    state.modalOpen = false;
    setCheckoutBlocked(false);
  }
}

export function handleConfirm(event) {
  if (!state.activeConfirmation) {
    state.activeConfirmation = runConfirmation(event).finally(() => {
      state.activeConfirmation = null;
    });
  }
  return state.activeConfirmation;
}
