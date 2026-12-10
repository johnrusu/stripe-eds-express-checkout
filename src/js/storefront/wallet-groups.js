import { SELECTOR, STRIPE, WALLET_GROUP } from "../constants.js";
import { state } from "./state.js";

const { PAYPAL } = STRIPE.WALLET_METHOD;
const { AUTO, NEVER } = STRIPE.WALLET_METHOD_MODE;

/**
 * `paymentMethods` option that offers PayPal only.
 * @type {Object<string, string>}
 */
const PAYPAL_ONLY = Object.freeze(
  Object.fromEntries(
    Object.values(STRIPE.WALLET_METHOD).map((method) => [
      method,
      method === PAYPAL ? AUTO : NEVER,
    ])
  )
);

/**
 * The two Express Checkout Elements of the page. PayPal has its own element,
 * because Stripe does not show the PayPal button when the element asks for a
 * phone number, and PayPal does not provide one. The main element offers every
 * other wallet and keeps the phone request.
 * @type {ReadonlyArray<{key: string, selector: string, getOptions: function(Object): Object}>}
 */
export const WALLET_GROUP_DEFINITIONS = Object.freeze([
  {
    key: WALLET_GROUP.MAIN,
    selector: SELECTOR.wallet,
    getOptions: (options) => ({
      ...options,
      paymentMethods: { [PAYPAL]: NEVER },
    }),
  },
  {
    key: WALLET_GROUP.PAYPAL,
    selector: SELECTOR.paypalWallet,
    getOptions: (options) => ({
      ...options,
      phoneNumberRequired: false,
      paymentMethods: PAYPAL_ONLY,
    }),
  },
]);

/**
 * Whether the page has mounted wallet elements.
 * @returns {boolean}
 */
export const hasMountedWallets = () => state.walletGroups.length > 0;

/**
 * Set the payment amount on every mounted wallet element, so the wallet the
 * shopper opens next shows the same total.
 * @param {number} amount Amount in Stripe minor units.
 * @returns {Promise<void>}
 */
export const updateWalletAmount = async (amount) => {
  await Promise.all(
    state.walletGroups.map((group) => group.elements.update({ amount }))
  );
  state.currentAmount = amount;
};
