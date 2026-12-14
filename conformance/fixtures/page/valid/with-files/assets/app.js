fetch('data.json').then(function (response) { return response.json(); }).then(function (data) {
  var total = data.costs.reduce(function (sum, item) { return sum + item.cost; }, 0);
  document.getElementById('total').textContent = 'The total is ' + total + '.';
});
