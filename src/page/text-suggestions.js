// These are canvas controls; system AutoFill and writing suggestions can cover their UI.
export function disableTextSuggestions(field) {
  field.setAttribute("autocomplete", "off");
  field.setAttribute("autocorrect", "off");
  field.setAttribute("autocapitalize", "off");
  field.setAttribute("writingsuggestions", "false");
}
