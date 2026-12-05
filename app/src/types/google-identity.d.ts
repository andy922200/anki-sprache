declare namespace google.accounts.id {
  // Google documents `outline_dark`, but @types/google.accounts does not list it yet.
  function renderButton(
    parent: HTMLElement,
    options: Omit<GsiButtonConfiguration, 'theme'> & {
      theme?: GsiButtonConfiguration['theme'] | 'outline_dark'
    },
  ): void
}
