fetch('scene.motion.json').then(function (response) { return response.json(); }).then(function (scene) {
  document.title = scene.name;
});
