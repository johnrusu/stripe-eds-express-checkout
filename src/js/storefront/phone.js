import {
  CONSOLE,
  GET_ADDRESS_FORM_ATTRIBUTES,
  PHONE_REQUIREMENT,
  TEXT,
} from "../constants.js";
import { dom } from "./dom.js";
import { state } from "./state.js";
import { commerceGraphql } from "./config.js";

/**
 * The phone field is shown when the wallet gave no phone number (PayPal never
 * does) and the store requires one on addresses. The shopper types the number,
 * then pays with the wallet again; the next attempt uses it.
 */

/**
 * Read the number the shopper typed while the phone field is on the page.
 * @returns {string}
 */
export const getTypedPhone = () =>
  dom.phoneField.hidden ? "" : dom.phoneInput.value.trim();

/**
 * Read whether the store requires a phone on addresses, from the telephone
 * attribute of the address form. When the setting cannot be read, the phone
 * is treated as required, and the next call reads it again.
 * @returns {Promise<boolean>}
 */
export const isPhoneRequired = () => {
  if (!state.phoneRequired) {
    state.phoneRequired = commerceGraphql(GET_ADDRESS_FORM_ATTRIBUTES, {
      formCode: PHONE_REQUIREMENT.ADDRESS_FORM_CODE,
    })
      .then((data) =>
        Boolean(
          data?.attributesForm?.items?.find(
            (item) => item?.code === PHONE_REQUIREMENT.TELEPHONE_ATTRIBUTE
          )?.is_required
        )
      )
      .catch((error) => {
        console.warn(CONSOLE.phoneSettingFailed, error);
        state.phoneRequired = null;
        return true;
      });
  }
  return state.phoneRequired;
};

/**
 * Show the phone field with the message that asks for the number.
 */
export const showPhoneField = () => {
  dom.phoneFieldMessage.textContent = TEXT.phoneRequired;
  dom.phoneField.hidden = false;
};

/**
 * Hide and empty the phone field, and forget the store setting, for a new cart
 * or Commerce connection.
 */
export const resetPhoneField = () => {
  dom.phoneField.hidden = true;
  dom.phoneInput.value = "";
  state.phoneRequired = null;
};
