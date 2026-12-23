export const environment = {
  // The headless map renderer reaches the services only on the Docker network.
  reviewApiUrl: window.location.hostname === 'routeplanner-ui'
    ? 'http://routeplanner-api:8080'
    : 'https://routing-api.localtest.me',
};