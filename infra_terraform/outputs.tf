output "website_url" {
    description = "The DNS link to the ALB"
    value = "https://${aws_lb.public_alb.dns_name}"
}