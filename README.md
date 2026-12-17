# h3-viewer
View Uber H3 cells on a map

You can preview it at: https://clupasq.github.io/h3-viewer/

## URL Parameters

The page supports url parameters to specify the initial position on the map, in two ways:

### lat/lng/zoom

The link https://clupasq.github.io/h3-viewer/?lat=59.4&lng=24.7&zoom=10 will show the map centered around Tallinn, Estonia.

### One H3 cell id

The link https://clupasq.github.io/h3-viewer/?h3=8a589c98475ffff will highlight an H3 cell of resolution 10 somewhere in Lagos, Nigeria.

## Other Tips

Clicking on an H3 cell will select it and copy its ID to the clipboard. The desired format (string or integer) can be selected in the top-right corner or using the URL parameter like https://clupasq.github.io/h3-viewer/?useIntegerFormat=1

The IDs of all cells can be shown on the map by using the "Show cell IDs" checkbox in the top-right corner or the URL parameter like https://clupasq.github.io/h3-viewer/?showCellIds=1
