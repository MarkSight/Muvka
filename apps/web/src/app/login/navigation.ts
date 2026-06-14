type LoginLocation = {
  replace(path: string): void;
};

export function completeLoginNavigation(location: LoginLocation): void {
  location.replace("/");
}
