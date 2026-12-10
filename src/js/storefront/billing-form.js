import { TEXT } from "../constants.js";
import { dom } from "./dom.js";
import { isCompleteWalletAddress } from "./wallet-address.js";

/**
 * The billing form is shown when the wallet gave no billing address and the
 * cart has neither a billing nor a shipping address to use (a virtual product).
 * The shopper fills it in, then pays with the wallet again; the next attempt
 * uses it as the billing address, in the wallet address shape.
 */

/**
 * The form's inputs, in the order they are cleared.
 * @returns {HTMLInputElement[]}
 */
const getInputs = () => [
  dom.billingFirstname,
  dom.billingLastname,
  dom.billingStreet,
  dom.billingCity,
  dom.billingPostcode,
  dom.billingCountry,
  dom.billingPhone,
];

/**
 * Read a trimmed input value.
 * @param {HTMLInputElement} input Form input.
 * @returns {string}
 */
const readInput = (input) => input.value.trim();

/**
 * Read the billing address the shopper entered, while the form is on the page.
 * @returns {{name: string, phone?: string, address: Object}|null} Wallet-shaped
 *   address, or null when the form is hidden or incomplete.
 */
export const getFormBillingWallet = () => {
  if (dom.billingForm.hidden) {
    return null;
  }
  const wallet = {
    name: TEXT.fullName(
      readInput(dom.billingFirstname),
      readInput(dom.billingLastname)
    ),
    phone: readInput(dom.billingPhone) || undefined,
    address: {
      line1: readInput(dom.billingStreet),
      city: readInput(dom.billingCity),
      country: readInput(dom.billingCountry).toUpperCase(),
      postal_code: readInput(dom.billingPostcode),
    },
  };
  return isCompleteWalletAddress(wallet) ? wallet : null;
};

/**
 * Read the phone typed in the billing form, while the form is on the page.
 * @returns {string}
 */
export const getFormBillingPhone = () =>
  dom.billingForm.hidden ? "" : readInput(dom.billingPhone);

/**
 * Show the billing form with the message that asks for the address.
 */
export const showBillingForm = () => {
  dom.billingFormMessage.textContent = TEXT.billingRequired;
  dom.billingForm.hidden = false;
};

/**
 * Hide and empty the billing form, for a new cart.
 */
export const resetBillingForm = () => {
  dom.billingForm.hidden = true;
  getInputs().forEach((input) => {
    input.value = "";
  });
};
