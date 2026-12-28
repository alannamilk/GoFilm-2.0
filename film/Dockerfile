FROM golang:1.25-alpine AS builder

RUN apk add --no-cache ca-certificates git build-base



WORKDIR /build

COPY ./server/go.mod ./server/go.sum ./
RUN --mount=type=cache,target=/go/pkg/mod \
    go mod download


COPY ./server .


RUN --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=0 GOOS=linux \
    go build -ldflags="-s -w" -o /build/gofilm ./main.go


FROM alpine:3.21

RUN apk add --no-cache ca-certificates tzdata && \
    cp /usr/share/zoneinfo/Asia/Shanghai /etc/localtime && \
    echo "Asia/Shanghai" > /etc/timezone

ENV TZ=Asia/Shanghai
WORKDIR /

COPY --from=builder /build/gofilm /gofilm

ENTRYPOINT ["/gofilm"]
