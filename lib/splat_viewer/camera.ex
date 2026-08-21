defmodule SplatViewer.Camera do
  @moduledoc """
  A starting viewpoint for a scene.

  No splat format carries a camera. A `.sog` file is a list of gaussians and
  nothing else, so a viewer that opens without one points wherever its default
  happens to point — which, for most real captures, is at nothing.

  `SplatTools.prepare/3` derives one of these when it converts a capture, and
  the right thing to do with it is store it beside the file. This struct is
  what travels between the two.
  """

  @typedoc "A point or direction in the scene's own coordinate space."
  @type vector :: {number(), number(), number()}

  @type t :: %__MODULE__{
          position: vector(),
          target: vector(),
          fov: number()
        }

  @enforce_keys [:position, :target]
  defstruct [:position, :target, fov: 50.0]

  @doc """
  Builds a camera from a map, accepting either atom or string keys.

  Both because it arrives two ways: as a struct from `splat_tools` in the same
  VM, or as JSON out of a database column, where the keys are strings and the
  vectors are lists rather than tuples.

      iex> SplatViewer.Camera.new(%{"position" => [1, 2, 3], "target" => [0, 0, 0]})
      {:ok, %SplatViewer.Camera{position: {1, 2, 3}, target: {0, 0, 0}, fov: 50.0}}
  """
  @spec new(map() | t()) :: {:ok, t()} | {:error, String.t()}
  def new(%__MODULE__{} = camera), do: {:ok, camera}

  def new(map) when is_map(map) do
    with {:ok, position} <- vector(map, "position"),
         {:ok, target} <- vector(map, "target"),
         {:ok, fov} <- fov(map),
         :ok <- check_distinct(position, target) do
      {:ok, %__MODULE__{position: position, target: target, fov: fov}}
    end
  end

  def new(other),
    do: {:error, "expected a map or a #{inspect(__MODULE__)}, got #{inspect(other)}"}

  # A camera standing on its own target has no direction to look in and no
  # radius to orbit around. The viewer divides by that radius, and the result
  # is a NaN that neither `Math.min` nor `Math.max` filters out — so one drag
  # puts the camera permanently nowhere.
  defp check_distinct(same, same) do
    {:error, "position and target must differ — a camera cannot look at where it already is"}
  end

  defp check_distinct(_position, _target), do: :ok

  @doc """
  Builds a camera, raising on anything invalid.
  """
  @spec new!(map() | t()) :: t()
  def new!(input) do
    case new(input) do
      {:ok, camera} -> camera
      {:error, reason} -> raise ArgumentError, reason
    end
  end

  defp vector(map, key) do
    case fetch(map, key) do
      {:ok, {x, y, z}} when is_number(x) and is_number(y) and is_number(z) ->
        {:ok, {x, y, z}}

      {:ok, [x, y, z]} when is_number(x) and is_number(y) and is_number(z) ->
        {:ok, {x, y, z}}

      {:ok, other} ->
        {:error, "#{key} must be three numbers, got #{inspect(other)}"}

      :error ->
        {:error, "a camera needs a #{key}"}
    end
  end

  # A field of view of zero or 180 degrees has no geometry to speak of, and the
  # renderer would divide by zero or turn the scene inside out rather than say
  # so.
  defp fov(map) do
    case fetch(map, "fov") do
      :error ->
        {:ok, 50.0}

      {:ok, nil} ->
        {:ok, 50.0}

      {:ok, fov} when is_number(fov) and fov > 0 and fov < 180 ->
        {:ok, fov}

      {:ok, other} ->
        {:error, "fov must be a number of degrees in (0, 180), got #{inspect(other)}"}
    end
  end

  defp fetch(map, key) do
    case Map.fetch(map, key) do
      {:ok, value} -> {:ok, value}
      :error -> Map.fetch(map, String.to_existing_atom(key))
    end
  rescue
    ArgumentError -> :error
  end

  @doc """
  Renders a camera as the JSON the browser hook reads.

      iex> camera = SplatViewer.Camera.new!(%{position: [2, 1, -2], target: [0, 0, 0]})
      iex> camera |> SplatViewer.Camera.to_json() |> Jason.decode!()
      %{"fov" => 50.0, "position" => [2, 1, -2], "target" => [0, 0, 0]}
  """
  @spec to_json(t()) :: String.t()
  def to_json(%__MODULE__{} = camera) do
    Jason.encode!(%{
      position: Tuple.to_list(camera.position),
      target: Tuple.to_list(camera.target),
      fov: camera.fov
    })
  end
end
